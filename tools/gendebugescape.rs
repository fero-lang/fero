// Prints the tables of lib/std/src/unicode.fr that say which chars char and
// str Debug write as \u{...}: rustc's own Debug decides (a char that is
// Grapheme_Extend or not printable), so Fero matches the Unicode version of
// the rustc that runs this.
//
//   rustc -O tools/gendebugescape.rs -o /tmp/gde && /tmp/gde
//
// Paste the output over the DEBUG_ESCAPE_* tables.

fn main() {
    // Ranges [lo, hi] of escaped chars; \0 \t \n \r (escaped otherwise) and
    // the surrogates (no chars) join their neighbours.
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for u in 0..=0x10FFFFu32 {
        let esc = match char::from_u32(u) {
            Some(c) => c < ' ' || format!("{:?}", c).starts_with("'\\u{"),
            None => true,
        };
        if !esc {
            continue;
        }
        match ranges.last_mut() {
            Some(l) if l.1 + 1 == u => l.1 = u,
            _ => ranges.push((u, u)),
        }
    }
    // A range across a plane boundary is split there.
    let mut split = Vec::new();
    for &(lo, hi) in &ranges {
        let mut lo = lo;
        while lo >> 16 < hi >> 16 && lo < 0x20000 {
            split.push((lo, lo | 0xFFFF));
            lo = (lo | 0xFFFF) + 1;
        }
        split.push((lo, hi));
    }
    let plane = |p: u32| -> Vec<u32> {
        split
            .iter()
            .filter(|r| r.0 >> 16 == p)
            .flat_map(|r| [r.0 & 0xFFFF, r.1 & 0xFFFF])
            .collect()
    };
    let rest: Vec<u32> = split
        .iter()
        .filter(|r| r.0 >= 0x20000)
        .flat_map(|r| [r.0, r.1])
        .collect();
    table("DEBUG_ESCAPE_BMP", "u16", &plane(0));
    table("DEBUG_ESCAPE_SMP", "u16", &plane(1));
    table("DEBUG_ESCAPE_REST", "u32", &rest);
}

fn table(name: &str, ty: &str, v: &[u32]) {
    println!("pub(crate) static {}: [{}; {}] = [", name, ty, v.len());
    let mut line = String::from("   ");
    for x in v {
        let s = format!(" {:#x},", x);
        if line.len() + s.len() > 100 {
            println!("{}", line);
            line = String::from("   ");
        }
        line.push_str(&s);
    }
    println!("{}", line);
    println!("];");
}
