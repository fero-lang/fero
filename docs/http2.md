# HTTP/2 in `std::http`

Following Go's `net/http` philosophy, HTTP/2 is not a separate package but a protocol that `std::http` servers and clients negotiate automatically when both peers support it. The user-facing API stays unchanged (`Request`, `Response`, async handlers `Request -> Future<Output = Response>`, `Client`); messages report `Version::HTTP_2`, with a few protocol configuration switches.

Implements RFC 9113 (HTTP/2) and RFC 7541 (HPACK). Priorities (deprecated by RFC 9113) are parsed and ignored; server push is disabled (the client advertises `SETTINGS_ENABLE_PUSH = 0`).

## Protocol Negotiation

| | Over TLS | Cleartext |
|---|---|---|
| **Server** | An acceptor without explicit ALPN protocols offers `h2` then `http/1.1` | `Server::protocols` with `unencrypted_http2`: a connection starting with the HTTP/2 client preface speaks HTTP/2 via prior knowledge (no `Upgrade: h2c`, which RFC 9113 removed) |
| **Client** | Offers `h2` then `http/1.1` via ALPN and speaks whichever protocol the server selects | `ClientBuilder::http2_prior_knowledge()`: speaks HTTP/2 from the first byte |

`ClientBuilder::http1_only()` restricts the client to HTTP/1.1. On the server, `Protocols` exposes `http1`, `http2`, and `unencrypted_http2` (with `http1` and `http2` enabled by default).

## Module Layout

```text
lib/std/src/http/hpack/   std::http::hpack (public)
  mod.fr        Encoder, Decoder, HeaderField: dynamic/static tables, integers, strings
  huffman.fr    Canonical Huffman encoder and decoder
lib/std/src/http/h2/
  mod.fr        Frame parsing, validation, encoding; Core shared connection state; stream bodies
  server.fr     Async HTTP/2 server connection
  client.fr     Async HTTP/2 client connection (ClientConn)
```

## Server Connection

Built around shared connection state (`Arc<Core>`) coordinated via `Mutex` and async `Waker`s:

- An **async reader task** reads frames from the transport and updates shared connection state (streams, HPACK decoder, flow-control windows) under the connection mutex, waking tasks waiting on stream data or send windows.
- A dedicated **async writer task** serializes outbound frames from a queue and writes them in order (batching multiple frames per write) so the reader never blocks on a slow peer.
- A complete `HEADERS` (plus any `CONTINUATION`) block spawns an **async handler task** for the stream (wrapped in `CatchUnwindFut` for per-stream panic recovery) with a `Request` whose `Body` reads from the stream's bounded pipe.
- Inbound `DATA` frames feed the stream's pipe (bounded by the server's receive window). Reading from the body triggers batched `WINDOW_UPDATE` frames for both the stream and the connection once half the window has been consumed.
- The handler task writes its `Response`: `HEADERS` are HPACK-encoded and queued under a header mutex (`hmu`, acquired before the main mutex whenever both are needed so encoder dynamic-table updates match wire order), followed by `DATA` frames capped at the peer's `MAX_FRAME_SIZE`, each awaiting space in both the stream and connection send windows. If the handler returns without draining the request body, the server sends `RST_STREAM` (`NO_ERROR`) after the response.
- `SETTINGS` frames are acknowledged; `PING` frames are answered; `GOAWAY` from the peer stops accepting new streams. (`Server::close` stops accepting new connections while open connections continue until their idle timeout.)
- **Defaults and limits**: `MAX_CONCURRENT_STREAMS = 250` (excess streams receive `RST_STREAM` with `REFUSED_STREAM`), 1 MiB receive window per stream and per connection (`WINDOW_UPDATE` after half is read), 16 KiB `MAX_FRAME_SIZE`, header list capped at the server's `max_header_bytes` (exceeding returns 431), HPACK dynamic table size 4,096 bytes. `CONNECT` returns 501.
- Connection-level errors send `GOAWAY` with the appropriate error code and close the connection; stream-level errors send `RST_STREAM`. The idle timeout closes connections with no active streams.

## Client Connection

Shares the same `Core` design (an async reader task and an async writer task):

- Pooled HTTP/2 connections (shared across `Client` clones) are keyed by `scheme + host + port`. Each request acquires a stream on an existing connection that has capacity under the peer's `MAX_CONCURRENT_STREAMS` and is not draining (`GOAWAY`); otherwise a new connection is dialed. Stream ID allocation and `HEADERS` queuing happen atomically under `hmu` so stream IDs leave strictly in order.
- **Receive windows**: 4 MiB per stream, 1 GiB for the connection. Idle connections with no open streams close after 90 seconds.
- **Sending a request**: Encodes `HEADERS` (`:method`, `:scheme`, `:authority`, `:path` pseudo-headers followed by lowercased headers with connection-specific headers stripped), streams the body as `DATA` frames respecting send windows, and sets `END_STREAM`.
- The reader task delivers response `HEADERS` to the awaiting request and inbound `DATA` to the response body pipe; consuming the body sends `WINDOW_UPDATE` frames.
- Dropping a response body before reading it to completion cleans up the stream; the request timeout bounds every await on the stream (send window, headers, body) and resets the stream (`CANCEL`) on expiration.
- Refused streams (`REFUSED_STREAM`, or stream IDs above a `GOAWAY`'s last-stream-ID) never reached the server handler and are retried on a fresh connection when the request body is replayable.

## Messages

- `Version::HTTP_2`; `Debug` formats it as `"HTTP/2.0"`.
- Request and response headers use the same `HeaderMap` (lowercased header names) as HTTP/1.1; on the server, `host` is populated from `:authority`.
- `Content-Length` is validated against the total `DATA` bytes received (a mismatch raises a stream error per RFC 9113 Section 8.1.1).
- Trailers are currently parsed and discarded upon receipt.

## Tests

- `tests/run/hpack.fr`: RFC 7541 Appendix C test vectors (C.2 through C.6, with and without Huffman coding), integer edge cases, table eviction and dynamic size updates, and malformed input handling.
- `tests/run/http2.fr`: Fero client and server over TLS and cleartext prior knowledge; HTTP/1.1 fallback when either side restricts protocols; 100 concurrent requests multiplexed on one connection; 5 MB bidirectional flow-control transfers and streaming responses without a known length; timeout stream cancellation; hand-crafted frames testing `PING`, malformed requests (`RST_STREAM` `PROTOCOL_ERROR`), `DATA` after `END_STREAM` (`STREAM_CLOSED`), and connection errors (`GOAWAY` with `PROTOCOL_ERROR`, `COMPRESSION_ERROR`, `FLOW_CONTROL_ERROR`, `FRAME_SIZE_ERROR`).
- Manual interoperability checks (not in CI): `curl --http2` and Go's HTTP/2 client against Fero's server (200 concurrent streams, 20 MB each way), and Fero's client against Go's server (TLS and prior knowledge).
