//! Notebook kernel ownership and IPC. Each bridge owns its own Jupyter process.
use crate::{projects, python_macros, session::WorkspaceState};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, path::BaseDirectory};

const MAX_MESSAGE: u64 = 8 * 1024 * 1024;
const MAX_SOURCE: usize = 1024 * 1024;
type Key = (u64, String);

#[derive(Default)]
struct Registry {
    closing: bool,
    sessions: HashMap<Key, Arc<Kernel>>,
}

#[derive(Default)]
pub struct Kernels(Mutex<Registry>);

struct Kernel {
    input: Mutex<Option<ChildStdin>>,
    output: Mutex<BufReader<ChildStdout>>,
    child: Mutex<Option<Child>>,
    busy: AtomicBool,
    ready: AtomicBool,
    python: PathBuf,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    outputs: Vec<Value>,
    #[serde(alias = "execution_count")]
    execution_count: Option<u64>,
    failed: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputEvent<'a> {
    run_id: &'a str,
    output: Option<&'a Value>,
}

impl Kernel {
    fn start(app: &AppHandle, python: PathBuf, directory: &Path) -> Result<Self, String> {
        let resource = "python/tablune_notebook.py";
        let bundled = app.path().resolve(resource, BaseDirectory::Resource).ok();
        let runner = bundled
            .filter(|path| path.is_file())
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join(resource));
        let mut command = Command::new(&python);
        command
            .arg("-u")
            .arg(runner)
            .current_dir(directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("No se pudo iniciar Python: {error}"))?;
        let input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        Ok(Self {
            input: Mutex::new(Some(input)),
            output: Mutex::new(BufReader::new(output)),
            child: Mutex::new(Some(child)),
            busy: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            python,
        })
    }

    fn send(&self, message: Value) -> Result<(), String> {
        let mut input = self.input.lock().map_err(|error| error.to_string())?;
        let pipe = input.as_mut().ok_or("Se cerró el kernel de Python")?;
        let mut bytes = serde_json::to_vec(&message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        pipe.write_all(&bytes)
            .map_err(|error| format!("No se pudo comunicar con Python: {error}"))
    }

    fn execute(&self, app: &AppHandle, run_id: &str, source: String) -> Result<Execution, String> {
        self.send(json!({"kind": "execute", "source": source}))?;
        let mut reader = self.output.lock().map_err(|error| error.to_string())?;
        loop {
            let mut line = String::new();
            let size = reader
                .by_ref()
                .take(MAX_MESSAGE)
                .read_line(&mut line)
                .map_err(|error| error.to_string())?;
            if size == 0 {
                return Err("Se cerró el kernel de Python".into());
            }
            if size as u64 >= MAX_MESSAGE {
                return Err("La respuesta del kernel supera el límite de tamaño".into());
            }
            let event: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
            match event["event"].as_str() {
                Some("ready") => self.ready.store(true, Ordering::Release),
                Some("clear" | "output") => {
                    let _ = app.emit(
                        "tablune-notebook-output",
                        OutputEvent {
                            run_id,
                            output: event.get("output"),
                        },
                    );
                }
                Some("done") => {
                    return serde_json::from_value(event).map_err(|error| error.to_string());
                }
                Some("fatal") => {
                    return Err(event["message"]
                        .as_str()
                        .unwrap_or("Error del kernel de Python")
                        .into());
                }
                _ => return Err("Respuesta inesperada del kernel de Python".into()),
            }
        }
    }

    fn stop(&self) {
        if let Ok(mut pipe) = self.input.lock() {
            pipe.take();
        }
        if let Ok(mut child) = self.child.lock()
            && let Some(mut child) = child.take()
        {
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(8);
                while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(50));
                }
                let _ = child.kill();
                let _ = child.wait();
            });
        }
    }
}

impl Drop for Kernel {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Kernels {
    pub(crate) fn is_running(&self, project_id: Option<u64>) -> Result<bool, String> {
        let registry = self.0.lock().map_err(|error| error.to_string())?;
        Ok(registry.sessions.iter().any(|((owner, _), kernel)| {
            project_id.is_none_or(|id| id == *owner) && kernel.busy.load(Ordering::Acquire)
        }))
    }

    fn remove(&self, project_id: u64, notebook_id: Option<&str>) {
        if let Ok(mut registry) = self.0.lock() {
            registry.sessions.retain(|(owner, id), kernel| {
                let keep = *owner != project_id || notebook_id.is_some_and(|target| id != target);
                if !keep {
                    kernel.stop();
                }
                keep
            });
        }
    }

    pub(crate) fn close_project(&self, project_id: u64) {
        self.remove(project_id, None);
    }

    pub(crate) fn close_notebook(&self, project_id: u64, notebook_id: &str) {
        self.remove(project_id, Some(notebook_id));
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut registry) = self.0.lock() {
            registry.closing = true;
            for (_, kernel) in registry.sessions.drain() {
                kernel.stop();
            }
        }
    }
}

#[tauri::command]
pub async fn notebook_run(
    app: AppHandle,
    project_id: u64,
    notebook_id: String,
    cell_id: String,
    run_id: String,
    interpreter: Option<String>,
) -> Result<Execution, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = app.state::<WorkspaceState>();
        let kernels = app.state::<Kernels>();
        let key = (project_id, notebook_id);
        let project = projects::handle(&workspace, project_id)?;
        let current = projects::lock_project(&project)?;
        let content = projects::notebook::kernel_input(&current, &key.1, &cell_id)?;
        let (source, path) = content;
        if source.len() > MAX_SOURCE {
            return Err("El código de una celda no puede superar 1 MiB".into());
        }
        let directory = path
            .or_else(|| app.path().home_dir().ok())
            .unwrap_or_else(std::env::temp_dir);
        let python = interpreter.map(PathBuf::from);
        let mut registry = kernels.0.lock().map_err(|error| error.to_string())?;
        if registry.closing {
            return Err("Tablune se está cerrando".into());
        }
        let kernel = if let Some(kernel) = registry.sessions.get(&key) {
            if python.as_ref().is_some_and(|path| path != &kernel.python) {
                return Err("Reinicia el kernel antes de cambiar de entorno".into());
            }
            kernel.clone()
        } else {
            let python = match python {
                Some(path) if path.is_absolute() => path,
                Some(_) => {
                    return Err("Selecciona un intérprete Python con una ruta absoluta".into());
                }
                None => PathBuf::from(python_macros::notebook_interpreter(&app)?),
            };
            let kernel = Arc::new(Kernel::start(&app, python, &directory)?);
            registry.sessions.insert(key.clone(), kernel.clone());
            kernel
        };
        if kernel.busy.swap(true, Ordering::AcqRel) {
            return Err("Este cuaderno ya está ejecutando una celda".into());
        }
        drop(registry);
        drop(current);

        let result = kernel.execute(&app, &run_id, source);
        let mut registry = kernels.0.lock().map_err(|error| error.to_string())?;
        if result.is_err()
            && registry
                .sessions
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &kernel))
        {
            registry.sessions.remove(&key);
            kernel.stop();
        }
        kernel.busy.store(false, Ordering::Release);
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn notebook_interrupt(
    app: AppHandle,
    project_id: u64,
    notebook_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let kernels = app.state::<Kernels>();
        let key = (project_id, notebook_id);
        let mut registry = kernels.0.lock().map_err(|error| error.to_string())?;
        if let Some(kernel) = registry.sessions.get(&key)
            && kernel.busy.load(Ordering::Acquire)
        {
            if kernel.ready.load(Ordering::Acquire) {
                kernel.send(json!({"kind": "interrupt"}))?;
            } else if let Some(kernel) = registry.sessions.remove(&key) {
                kernel.stop();
            }
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn notebook_restart(app: AppHandle, project_id: u64, notebook_id: String) {
    app.state::<Kernels>()
        .close_notebook(project_id, &notebook_id);
}

#[tauri::command]
pub fn notebook_running(app: AppHandle, project_id: Option<u64>) -> Result<bool, String> {
    app.state::<Kernels>().is_running(project_id)
}
