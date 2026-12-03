use crate::AnyError;
use crate::external::External;
use crate::isolate::Isolate;
use std::collections::HashMap;
use std::rc::Rc;
use std::thread;
use tokio::sync::{mpsc, oneshot};

type WorkerResult<T> = Result<T, String>;

pub(crate) struct DescribeCommand {
    actor_type: String,
    action: String,
    reply: oneshot::Sender<WorkerResult<Option<String>>>,
}

#[derive(Clone)]
pub(crate) struct DescribeWorker {
    sender: mpsc::UnboundedSender<DescribeCommand>,
}

impl DescribeWorker {
    pub(crate) fn spawn(app_id: String, bundle: String, env: HashMap<String, String>, external: External) -> Result<Self, AnyError> {
        let (sender, receiver) = mpsc::unbounded_channel();
        thread::Builder::new()
            .name(format!("katsudou-describe-{app_id}"))
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        eprintln!("describe worker runtime error: {error}");
                        return;
                    }
                };
                runtime.block_on(run_describe_worker(bundle, env, external, receiver));
            })?;
        Ok(Self { sender })
    }

    pub(crate) async fn describe(
        &self,
        actor_type: &str,
        action: &str,
    ) -> WorkerResult<Option<String>> {
        let (reply, response) = oneshot::channel();
        self.sender
            .send(DescribeCommand {
                actor_type: actor_type.to_owned(),
                action: action.to_owned(),
                reply,
            })
            .map_err(|_| "describe worker stopped".to_owned())?;
        response
            .await
            .map_err(|_| "describe worker dropped its response".to_owned())?
    }
}

pub(crate) async fn run_describe_worker(
    bundle: String,
    env: HashMap<String, String>,
    external: External,
    mut receiver: mpsc::UnboundedReceiver<DescribeCommand>,
) {
    // Describing needs no actor state, so the overlay lives in a throwaway in-memory db.
    let mut isolate = match open_scratch() {
        Ok(connection) => Isolate::load(&bundle, connection, env, external).await.map_err(|error| error.to_string()),
        Err(error) => Err(error.to_string()),
    };
    while let Some(command) = receiver.recv().await {
        let result = match &mut isolate {
            Ok(isolate) => isolate
                .describe(&command.actor_type, &command.action)
                .map_err(|error| error.to_string()),
            Err(error) => Err(error.clone()),
        };
        let _ = command.reply.send(result);
    }
}

fn open_scratch() -> Result<Rc<rusqlite::Connection>, AnyError> {
    let connection = rusqlite::Connection::open_in_memory()?;
    connection.execute_batch(crate::node::overlay::SCHEMA)?;
    Ok(Rc::new(connection))
}
