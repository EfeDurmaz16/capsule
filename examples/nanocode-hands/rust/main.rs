use std::{
    io::{self, BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
};

use nanocode_hands::{
    HandProvider, HandSize, HostFuture, ProvidedHand, ProvidedState, ProviderError,
};
use nanocode_sync::{block_on, oneshot};
use serde_json::{Value, json};

type Call = (Value, oneshot::Sender<Value>);
struct Capsule(mpsc::SyncSender<Call>);

fn uncertain() -> ProviderError {
    ProviderError::Uncertain {
        reason: "missing or invalid worker reply".into(),
    }
}

fn hand(data: &Value) -> Result<ProvidedHand, ProviderError> {
    let id = data["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(uncertain)?;
    Ok(ProvidedHand {
        id: id.into(),
        size: HandSize::parse(data["size"].as_str().ok_or_else(uncertain)?)
            .map_err(|_| uncertain())?,
        state: match data["state"].as_str() {
            Some("running") => ProvidedState::Running,
            Some("lost") => ProvidedState::Lost {
                reason: "worker reported loss".into(),
            },
            _ => return Err(uncertain()),
        },
        started_ms: data["started_ms"].as_u64().ok_or_else(uncertain)?,
        nano_usd_per_hour: data["nano_usd_per_hour"].as_u64().ok_or_else(uncertain)?,
    })
}

impl Capsule {
    async fn call(&self, request: Value) -> Result<Value, ProviderError> {
        let (send, reply) = oneshot::channel();
        self.0
            .try_send((request.clone(), send))
            .map_err(|_| ProviderError::Unavailable {
                reason: "worker unavailable or busy".into(),
            })?;
        let data = reply.await.map_err(|_| uncertain())?;
        match data["ok"].as_bool() {
            Some(true) => data.get("value").cloned().ok_or_else(uncertain),
            Some(false) => Err(match data["error"].as_str() {
                Some("unknown") => ProviderError::UnknownHand {
                    id: request["id"].as_str().ok_or_else(uncertain)?.into(),
                },
                Some("exhausted") => ProviderError::Exhausted {
                    hands_max: data["limit"]
                        .as_u64()
                        .and_then(|n| n.try_into().ok())
                        .ok_or_else(uncertain)?,
                },
                Some("unavailable") => ProviderError::Unavailable {
                    reason: "provider unavailable".into(),
                },
                _ => uncertain(),
            }),
            None => Err(uncertain()),
        }
    }
}

impl HandProvider for Capsule {
    fn start(&self, size: HandSize) -> HostFuture<'_, Result<ProvidedHand, ProviderError>> {
        Box::pin(async move {
            let result = hand(&self.call(json!({"op":"start", "size":size.name()})).await?)?;
            if result.size != size {
                return Err(uncertain());
            }
            Ok(result)
        })
    }

    fn stop<'a>(&'a self, id: &'a str) -> HostFuture<'a, Result<(), ProviderError>> {
        Box::pin(async move {
            let value = self.call(json!({"op":"stop", "id":id})).await?;
            if !value.is_null() {
                return Err(uncertain());
            }
            Ok(())
        })
    }

    fn list(&self) -> HostFuture<'_, Result<Vec<ProvidedHand>, ProviderError>> {
        Box::pin(async move {
            let hands = self.call(json!({"op":"list"})).await?;
            hands
                .as_array()
                .ok_or_else(uncertain)?
                .iter()
                .map(hand)
                .collect()
        })
    }
}

// One owner for both pipes. Even if a caller drops its future, drain its reply
// before dispatching the next request. A broken pipe never triggers a retry.
fn serve(rx: mpsc::Receiver<Call>) -> io::Result<()> {
    let mut child = Command::new("node")
        .arg(std::env::args_os().nth(1).expect("worker path"))
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let result = (|| -> io::Result<()> {
        for (request, reply) in rx {
            if reply.is_closed() {
                continue;
            }
            writeln!(input, "{request}")?;
            let mut line = String::new();
            output.read_line(&mut line)?;
            let data = serde_json::from_str(&line).map_err(io::Error::other)?;
            let _ = reply.send(data);
        }
        Ok(())
    })();
    drop(input);
    drop(output);
    if !child.wait()?.success() {
        return Err(io::Error::other("worker exited unsuccessfully"));
    }
    result
}

async fn smoke(provider: &dyn HandProvider) -> Result<(), ProviderError> {
    assert!(provider.list().await?.is_empty());
    let first = provider.start(HandSize::Default).await?;
    assert_eq!(first.state, ProvidedState::Running);
    assert_eq!(
        provider.list().await?.as_slice(),
        std::slice::from_ref(&first)
    );
    assert!(matches!(
        provider.start(HandSize::Large).await,
        Err(ProviderError::Unavailable { .. })
    ));
    let second = provider.start(HandSize::Default).await?;
    assert_ne!(first.id, second.id);
    assert_eq!(
        provider.start(HandSize::Default).await,
        Err(ProviderError::Exhausted { hands_max: 2 })
    );
    provider.stop(&second.id).await?;
    provider.stop(&first.id).await?;
    assert!(provider.list().await?.is_empty());
    assert_eq!(
        provider.stop(&first.id).await,
        Err(ProviderError::UnknownHand { id: first.id })
    );
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (tx, rx) = mpsc::sync_channel(1);
    let worker = thread::spawn(move || serve(rx));
    let result = block_on(smoke(&Capsule(tx)));
    worker.join().expect("worker thread failed")?;
    result?;
    println!("Nanocode HandProvider: start, list, size, capacity, stop and stale stop passed");
    Ok(())
}
