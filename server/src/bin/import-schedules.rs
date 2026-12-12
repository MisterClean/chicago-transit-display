//! Install a validated official archive into the local schedule directory.
use near_and_next_server::schedule::{Error, Operator, refresh};
fn main() -> Result<(), Error> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let [dir, op, archive] = args.as_slice() else {
        return Err("Usage: import-schedules DATA_DIR cta|metra ARCHIVE.zip".into());
    };
    let operator = Operator::ALL
        .into_iter()
        .find(|o| Some(o.name()) == op.to_str())
        .ok_or("unknown operator")?;
    let file = std::fs::File::open(archive)?;
    if file.metadata()?.len() > 150_000_000 {
        return Err("schedule archive too large".into());
    }
    let feed = refresh::install(std::path::Path::new(dir), operator, file)?;
    println!(
        "Installed {} through {}",
        feed.info.version, feed.info.coverage_end
    );
    Ok(())
}
