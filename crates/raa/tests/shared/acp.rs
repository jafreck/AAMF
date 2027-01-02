use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};

pub fn send(frame: Value) -> Result<()> {
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{frame}")?;
    stdout.flush()?;
    Ok(())
}

pub fn serve(answer: impl Fn(&str, &mut dyn BufRead) -> Result<Option<String>>) -> Result<()> {
    let mut input = io::stdin().lock();
    let mut line = String::new();
    while input.read_line(&mut line)? != 0 {
        let req: Value = serde_json::from_str(&line)?;
        line.clear();
        let result = match req["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":1,"agentCapabilities":{"cadreFinalMessage":true}})
            }
            Some("session/new") => json!({"sessionId":"fixture"}),
            Some("session/prompt") => {
                let prompt = req["params"]["prompt"][0]["text"]
                    .as_str()
                    .context("Missing prompt")?;
                let reply = answer(prompt, &mut input)?;
                send(
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture",
                    "update":{"sessionUpdate":"token_usage","model":"fixture","usage":{"inputTokens":9,"outputTokens":2}}}}),
                )?;
                let Some(text) = reply else {
                    send(
                        json!({"jsonrpc":"2.0","id":req["id"],"error":{"code":429,"message":"rate limited","data":{"retryAfterMs":1}}}),
                    )?;
                    continue;
                };
                send(
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture",
                    "update":{"sessionUpdate":"agent_message_chunk","messageId":"final","content":{"type":"text","text":text}}}}),
                )?;
                json!({"stopReason":"end_turn","usage":{"inputTokens":10,"outputTokens":2,"totalTokens":12}})
            }
            _ => bail!("Unexpected request"),
        };
        send(json!({"jsonrpc":"2.0","id":req["id"],"result":result}))?;
    }
    Ok(())
}
