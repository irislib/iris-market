use anyhow::{Context, Result, bail, ensure};
use iris_market_matcher::{
    desk::Rules,
    engine,
    runner::{self, Runner},
    text,
};
use serde_json::json;
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

const HELP: &str = "Iris Market matchmaker

  iris-market-matcher setup <profile> [--server wss://...]...
      Turn matching on for this profile and print the name people share requests with.
  iris-market-matcher run <profile> [--send] [--watch] [--wait 10] [--answer-minutes 10]
      Show what would be suggested. Nothing is suggested or saved without --send.
      --watch keeps running until stopped. Otherwise it makes one pass and exits.
  iris-market-matcher plan <input.json|->
      Match the requests and providers in a file. Uses no profile and no network.
  iris-market-matcher area <latitude> <longitude>
      Print the area code of about one kilometre to share instead of an exact place.

Output is JSON. setup and run read IRIS_MARKET_SECRET_KEY from secure credential storage.
Use a new key and a new profile folder that nothing else uses.";

const MAX_INPUT: u64 = 64 * 1024 * 1024;
const PAUSE: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    SetUp {
        dir: PathBuf,
        servers: Vec<String>,
    },
    Run {
        dir: PathBuf,
        send: bool,
        watch: bool,
        wait: u64,
        answer_minutes: u64,
    },
    Plan {
        source: String,
    },
    Area {
        latitude: f64,
        longitude: f64,
    },
}

fn parse(args: &[String]) -> Result<Command> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        [] | ["help" | "--help" | "-h"] => Ok(Command::Help),
        ["plan", source] => Ok(Command::Plan {
            source: (*source).into(),
        }),
        ["area", latitude, longitude] => Ok(Command::Area {
            latitude: latitude.parse().context("Enter the latitude first")?,
            longitude: longitude.parse().context("Enter a longitude")?,
        }),
        ["setup", dir, options @ ..] if !dir.starts_with('-') => {
            let mut servers = Vec::new();
            for option in options.chunks(2) {
                let ["--server", server] = option else {
                    bail!("Use --server followed by a wss:// address");
                };
                servers.push((*server).into());
            }
            Ok(Command::SetUp {
                dir: dir.into(),
                servers,
            })
        }
        ["run", dir, options @ ..] if !dir.starts_with('-') => run_options(dir, options),
        _ => bail!("Unknown command; use --help"),
    }
}

fn run_options(dir: &str, options: &[&str]) -> Result<Command> {
    let (mut send, mut watch, mut wait, mut answer_minutes) = (false, false, 10, 10);
    let mut options = options.iter();
    while let Some(option) = options.next() {
        let mut number = |range: std::ops::RangeInclusive<u64>| {
            options
                .next()
                .and_then(|value| value.parse().ok())
                .filter(|value| range.contains(value))
                .with_context(|| {
                    format!(
                        "{option} needs a number from {} to {}",
                        range.start(),
                        range.end()
                    )
                })
        };
        match *option {
            "--send" => send = true,
            "--watch" => watch = true,
            "--wait" => wait = number(0..=600)?,
            "--answer-minutes" => answer_minutes = number(1..=1440)?,
            _ => bail!("Unknown option; use --help"),
        }
    }
    Ok(Command::Run {
        dir: dir.into(),
        send,
        watch,
        wait,
        answer_minutes,
    })
}

fn secret() -> Result<String> {
    std::env::var("IRIS_MARKET_SECRET_KEY")
        .context("Set IRIS_MARKET_SECRET_KEY using secure credential storage")
}

fn read(source: &str) -> Result<engine::Input> {
    let mut bytes = Vec::new();
    let reader: Box<dyn Read> = if source == "-" {
        Box::new(std::io::stdin().lock())
    } else {
        Box::new(std::fs::File::open(source).context("Could not read the input file")?)
    };
    reader.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX_INPUT, "Input is too large");
    serde_json::from_slice(&bytes).context("Invalid input")
}

fn work(dir: &Path, send: bool, watch: bool, wait: Duration, rules: Rules) -> Result<()> {
    let mut runner = Runner::open(dir, &secret()?, send, rules)?;
    // Shared requests and earlier answers arrive in the background.
    std::thread::sleep(wait);
    let mut last = None;
    loop {
        let outcome = runner.pass()?;
        if last.as_ref() != Some(&outcome) {
            println!("{}", serde_json::to_string(&outcome)?);
        }
        last = Some(outcome);
        if !watch {
            break;
        }
        std::thread::sleep(PAUSE);
    }
    if send {
        std::thread::sleep(wait);
    }
    runner.close();
    Ok(())
}

fn run(command: Command) -> Result<()> {
    match command {
        Command::Help => println!("{HELP}"),
        Command::SetUp { dir, servers } => {
            let matchmaker = runner::set_up(&dir, &secret()?, &servers)?;
            println!("{}", json!({"matchmaker":matchmaker}));
        }
        Command::Plan { source } => {
            println!(
                "{}",
                serde_json::to_string(&engine::plan(&read(&source)?)?)?
            );
        }
        Command::Area {
            latitude,
            longitude,
        } => {
            let area = text::area([longitude, latitude]).context("Enter a place on Earth")?;
            println!("{}", json!({"area":area}));
        }
        Command::Run {
            dir,
            send,
            watch,
            wait,
            answer_minutes,
        } => {
            let rules = Rules {
                answer_seconds: answer_minutes * 60,
                ..Rules::default()
            };
            work(&dir, send, watch, Duration::from_secs(wait), rules)?;
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse(&args).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(line: &str) -> Result<Command> {
        parse(&line.split(' ').map(str::to_owned).collect::<Vec<_>>())
    }

    #[test]
    fn sending_is_never_the_default() {
        assert_eq!(
            command("run profile").unwrap(),
            Command::Run {
                dir: "profile".into(),
                send: false,
                watch: false,
                wait: 10,
                answer_minutes: 10
            }
        );
        assert_eq!(
            command("run profile --watch --send --answer-minutes 5 --wait 0").unwrap(),
            Command::Run {
                dir: "profile".into(),
                send: true,
                watch: true,
                wait: 0,
                answer_minutes: 5
            }
        );
        assert!(parse(&[]).is_ok_and(|c| c == Command::Help));
        for bad in [
            "run",
            "run --send",
            "run profile --Send",
            "run profile --wait",
            "run profile --wait -1",
            "run profile --answer-minutes 0",
            "setup profile --server",
            "setup profile wss://relay.example",
            "area 60.17",
            "area north east",
            "plan",
        ] {
            assert!(command(bad).is_err(), "{bad}");
        }
    }
}
