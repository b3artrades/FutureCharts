//! Indexes a folder of MBO files the way the app does: `cargo run --release --example index_dbn -- <folder>`
fn main() {
    let dir = std::env::args().nth(1).expect("folder");
    let t0 = std::time::Instant::now();
    let mut last = String::new();
    let days = futurecharts_lib::replay::open_folder(std::path::Path::new(&dir), &mut |p| {
        let line = format!("{} {} {:.0}%", p.file, p.phase, p.done * 100.0);
        if line != last {
            last = line;
        }
    })
    .expect("index");
    for d in &days {
        println!("{}", serde_json::to_string(d).unwrap());
    }
    println!("done in {:.1}s", t0.elapsed().as_secs_f64());
}
