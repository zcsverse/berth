use std::process::ExitCode;

fn main() -> ExitCode {
    let args = match berth_desktop_host::parse_args(std::env::args()) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("berth-desktop-host: {error}");
            return ExitCode::from(2);
        }
    };
    match berth_desktop_host::run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("berth-desktop-host: {error}");
            ExitCode::FAILURE
        }
    }
}
