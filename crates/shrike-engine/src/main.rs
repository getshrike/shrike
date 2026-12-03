#![forbid(unsafe_code)]
//! JSONL engine entry point. The TypeScript host is the only intended client.
//!
//! The process reads one request per line and writes one response per line
//! until stdin reaches EOF. `serve` selects that loop explicitly; no argument
//! keeps the historical loop so existing one-shot callers and tests continue
//! to work. A `shutdown` request ends the loop cleanly.
use shrike_core::TIMING_ENV;
use shrike_protocol::{ProtocolError, Response, decode_request, encode_line};
use std::io::{BufRead, Write};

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

fn main() {
    let arg = std::env::args_os().nth(1);
    if let Some(arg) = &arg
        && arg != "serve"
    {
        eprintln!(
            "shrike-engine: unknown argument {:?}; usage: shrike-engine [serve]",
            arg
        );
        std::process::exit(2);
    }
    let timing = std::env::var_os(TIMING_ENV).is_some();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    serve(stdin.lock(), &mut stdout, timing);
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::serve;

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
}
