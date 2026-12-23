#![forbid(unsafe_code)]
//! JSONL engine entry point. The TypeScript host is the only intended client.
//!
//! The process reads one request per line and writes one response per line
//! until stdin reaches EOF. `serve` selects that loop explicitly; no argument
//! keeps the historical loop so existing one-shot callers and tests continue
//! to work. A `shutdown` request ends the loop cleanly.
//!
//! `daemon --socket <path>` serves the same protocol on a Unix domain socket.
//! Each connection gets its own thread, so a resident client can keep the
//! engine warm across invocations instead of paying process startup per call.
use shrike_core::TIMING_ENV;
use shrike_protocol::{ProtocolError, Response, decode_request, encode_line};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

// Parsing and graph construction allocate many small strings on every worker
// thread. The system allocators serialize much of that; mimalloc does not.
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn serve<R: BufRead, W: Write>(mut input: R, output: &mut W, timing: bool) {
    let mut line = String::new();
    loop {
        let read_start = std::time::Instant::now();
        line.clear();
        match input.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        if timing {
            eprintln!(
                "shrike protocol: read_line={}ms",
                read_start.elapsed().as_millis()
            );
        }
        if line.trim().is_empty() {
            continue;
        }
        let decode_start = std::time::Instant::now();
        let decoded = decode_request(line.trim_end());
        if timing {
            eprintln!(
                "shrike protocol: decode={}ms",
                decode_start.elapsed().as_millis()
            );
        }
        let dispatch_start = std::time::Instant::now();
        let dispatched = match decoded {
            Ok(request) => {
                let shutdown = request.command == "shutdown";
                match shrike_engine::dispatch(&request) {
                    Ok(result) => Ok((request.id, result, shutdown)),
                    Err(error) => Err((
                        encode_line(&Response::failure(
                            Some(request.id),
                            ProtocolError::new(error.code(), error.to_string()),
                        )),
                        shutdown,
                    )),
                }
            }
            Err(error) => Err((encode_line(&Response::failure(None, error)), false)),
        };
        if timing {
            eprintln!(
                "shrike protocol: dispatch={}ms",
                dispatch_start.elapsed().as_millis()
            );
        }
        let write_start = std::time::Instant::now();
        let (written, shutdown) = match &dispatched {
            Ok((id, result, shutdown)) => {
                (shrike_engine::write_response(output, id, result), *shutdown)
            }
            Err((line, shutdown)) => (output.write_all(line.as_bytes()), *shutdown),
        };
        if written.is_err() {
            break;
        }
        let _ = output.flush();
        if timing {
            eprintln!(
                "shrike protocol: write={}ms",
                write_start.elapsed().as_millis()
            );
        }
        if shutdown {
            break;
        }
    }
}

fn usage() -> ! {
    eprintln!("shrike-engine: usage: shrike-engine [serve | daemon --socket <path>]");
    std::process::exit(2);
}

fn run_stdin(timing: bool) {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    serve(stdin.lock(), &mut stdout, timing);
}

fn main() {
    let timing = std::env::var_os(TIMING_ENV).is_some();
    let mut args = std::env::args_os().skip(1);
    let Some(command) = args.next() else {
        run_stdin(timing);
        return;
    };
    match command.to_str() {
        Some("serve") => {
            if args.next().is_some() {
                usage();
            }
            run_stdin(timing);
        }
        Some("daemon") => {
            let mut socket: Option<PathBuf> = None;
            while let Some(flag) = args.next() {
                if flag.to_str() == Some("--socket") {
                    socket = args.next().map(PathBuf::from);
                } else {
                    usage();
                }
            }
            let Some(socket) = socket else {
                usage();
            };
            if let Err(error) = daemon(&socket, timing) {
                eprintln!("shrike-engine: daemon failed: {error}");
                std::process::exit(1);
            }
        }
        _ => usage(),
    }
}

#[cfg(unix)]
fn serve_connection(stream: std::os::unix::net::UnixStream, timing: bool) {
    let Ok(reader) = stream.try_clone() else {
        return;
    };
    let mut writer = stream;
    serve(std::io::BufReader::new(reader), &mut writer, timing);
}

#[cfg(unix)]
fn daemon(socket: &Path, timing: bool) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};

    // Refuse to clobber a live daemon. A stale socket file fails the connect
    // probe and is replaced below.
    if UnixStream::connect(socket).is_ok() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AddrInUse,
            format!("another engine daemon is listening on {}", socket.display()),
        ));
    }
    if let Some(parent) = socket.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(socket);
    let listener = UnixListener::bind(socket)?;
    // The socket carries repository paths and analysis results. Keep it
    // private to the user who started the daemon.
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                std::thread::spawn(move || serve_connection(stream, timing));
            }
            Err(error) => {
                if timing {
                    eprintln!("shrike daemon: accept failed: {error}");
                }
            }
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn daemon(_socket: &Path, _timing: bool) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "the resident daemon requires a Unix domain socket",
    ))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::serve;
    #[cfg(unix)]
    use super::{daemon, serve_connection};

    #[test]
    fn serve_answers_until_eof_and_stops_on_shutdown() {
        let input = concat!(
            "{\"protocolVersion\":\"1.0\",\"id\":\"req_one\",\"command\":\"ping\",\"payload\":{}}\n",
            "{\"protocolVersion\":\"1.0\",\"id\":\"req_two\",\"command\":\"shutdown\",\"payload\":{}}\n",
            "{\"protocolVersion\":\"1.0\",\"id\":\"req_three\",\"command\":\"ping\",\"payload\":{}}\n",
        );
        let mut output = Vec::new();
        serve(Cursor::new(input.as_bytes()), &mut output, false);
        let lines: Vec<&str> = std::str::from_utf8(&output)
            .expect("utf8")
            .lines()
            .collect();
        assert_eq!(lines.len(), 2, "shutdown must stop before the third line");
        assert!(lines[0].contains("\"id\":\"req_one\""));
        assert!(lines[1].contains("\"id\":\"req_two\""));
    }

    #[test]
    fn serve_keeps_going_after_a_malformed_line() {
        let input = concat!(
            "not json\n",
            "{\"protocolVersion\":\"1.0\",\"id\":\"req_ok\",\"command\":\"ping\",\"payload\":{}}\n",
        );
        let mut output = Vec::new();
        serve(Cursor::new(input.as_bytes()), &mut output, false);
        let text = std::str::from_utf8(&output).expect("utf8");
        assert!(text.contains("\"ok\":false"));
        assert!(text.contains("\"id\":\"req_ok\""));
    }

    #[cfg(unix)]
    #[test]
    fn serve_connection_answers_ping_and_stops_on_shutdown() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixStream;

        let (client, server) = UnixStream::pair().expect("socket pair");
        let worker = std::thread::spawn(move || serve_connection(server, false));
        let mut writer = client.try_clone().expect("clone");
        let mut reader = BufReader::new(client);

        writer
            .write_all(
                b"{\"protocolVersion\":\"1.0\",\"id\":\"req_ping\",\"command\":\"ping\",\"payload\":{}}\n",
            )
            .expect("write ping");
        let mut line = String::new();
        reader.read_line(&mut line).expect("read ping");
        assert!(line.contains("\"id\":\"req_ping\""));
        assert!(line.contains("\"ok\":true"));

        writer
            .write_all(
                b"{\"protocolVersion\":\"1.0\",\"id\":\"req_stop\",\"command\":\"shutdown\",\"payload\":{}}\n",
            )
            .expect("write shutdown");
        line.clear();
        reader.read_line(&mut line).expect("read shutdown");
        assert!(line.contains("\"id\":\"req_stop\""));
        worker.join().expect("connection thread");
    }

    #[cfg(unix)]
    #[test]
    fn daemon_refuses_a_live_socket() {
        use std::os::unix::net::UnixListener;

        let directory = tempfile::tempdir().expect("tempdir");
        let socket = directory.path().join("engine.sock");
        let listener = UnixListener::bind(&socket).expect("bind");
        let error = daemon(&socket, false).expect_err("live socket must be refused");
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
        drop(listener);
    }
}
