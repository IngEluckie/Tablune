//! Jupyter notebook documents. Interpreter state belongs to the kernel supervisor.
use super::*;
use serde_json::{Value, json};
use std::io::Read;

pub(super) const MAX_BYTES: u64 = 32 * 1024 * 1024;
pub(super) const FORMAT: u8 = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotebookSummary {
    pub id: String,
    pub name: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotebookDocument {
    #[serde(flatten)]
    pub summary: NotebookSummary,
    #[serde(skip)]
    pub content: Option<Arc<Value>>,
}

impl NotebookDocument {
    pub(super) fn new(name: String, content: Value) -> Self {
        Self {
            summary: NotebookSummary {
                id: persistent_id(),
                name,
                revision: 0,
            },
            content: Some(Arc::new(content)),
        }
    }

    pub(super) fn content(&self) -> Result<&Value, String> {
        self.content
            .as_deref()
            .ok_or_else(|| "Falta el contenido del cuaderno".into())
    }
}

pub(super) fn is_path(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("ipynb"))
}

pub(super) fn title(path: &Path) -> Result<String, String> {
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or("Nombre de cuaderno inválido")?;
    name(stem)
}

pub(super) fn empty() -> Value {
    json!({
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}},
        "cells": [{
            "id": persistent_id(), "cell_type": "code", "metadata": {},
            "source": "", "outputs": [], "execution_count": null
        }]
    })
}

fn text(value: &Value) -> bool {
    value.is_string()
        || value
            .as_array()
            .is_some_and(|parts| parts.iter().all(Value::is_string))
}

fn normalize(mut value: Value) -> Result<Value, String> {
    if value["nbformat"] != 4 {
        return Err("El cuaderno debe usar el formato Jupyter 4".into());
    }
    let minor = value["nbformat_minor"]
        .as_u64()
        .ok_or("Versión menor de Jupyter inválida")?;
    if minor < 5 {
        value["nbformat_minor"] = json!(5);
        if let Some(cells) = value["cells"].as_array_mut() {
            for cell in cells {
                if cell.is_object() && cell.get("id").is_none() {
                    cell["id"] = json!(persistent_id());
                }
            }
        }
    }
    validate(&value)?;
    Ok(value)
}

pub(super) fn validate(value: &Value) -> Result<(), String> {
    if value["nbformat"] != 4
        || !value["nbformat_minor"]
            .as_u64()
            .is_some_and(|minor| minor >= 5)
        || !value["metadata"].is_object()
    {
        return Err("Formato o metadatos de cuaderno inválidos".into());
    }
    let cells = value["cells"]
        .as_array()
        .ok_or("El cuaderno debe contener una lista de celdas")?;
    if cells.len() > 10_000 {
        return Err("El cuaderno supera el límite de 10 000 celdas".into());
    }
    let mut ids = HashSet::new();
    for cell in cells {
        let id = cell["id"]
            .as_str()
            .ok_or("Falta el identificador de una celda")?;
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || !ids.insert(id)
            || !cell["metadata"].is_object()
            || !text(&cell["source"])
        {
            return Err("Identificador, código o metadatos de celda inválidos".into());
        }
        match cell["cell_type"].as_str() {
            Some("code") => {
                let outputs = cell["outputs"]
                    .as_array()
                    .ok_or("Salidas de celda inválidas")?;
                let count = cell
                    .get("execution_count")
                    .ok_or("Falta el número de ejecución")?;
                if outputs
                    .iter()
                    .any(|output| !output["output_type"].is_string())
                    || !(count.is_null() || count.is_number() && count.as_u64().is_some())
                {
                    return Err("Salidas o número de ejecución inválidos".into());
                }
            }
            Some("markdown" | "raw") => {}
            _ => return Err("Tipo de celda de Jupyter desconocido".into()),
        }
    }
    Ok(())
}

pub(super) fn parse(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("El cuaderno supera el límite de 32 MiB".into());
    }
    let value = serde_json::from_slice(bytes)
        .map_err(|error| format!("Archivo .ipynb inválido: {error}"))?;
    normalize(value)
}

pub(super) fn encode(value: &Value) -> Result<Vec<u8>, String> {
    validate(value)?;
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(
            "El cuaderno supera el límite de 32 MiB. Borra las salidas grandes para guardar."
                .into(),
        );
    }
    Ok(bytes)
}

pub(super) fn read(path: &Path) -> Result<Value, String> {
    if !is_path(path) {
        return Err("Selecciona un archivo .ipynb".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|error| error.to_string())?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    parse(&bytes)
}

pub(super) fn standalone(name: String, content: Value) -> ProjectData {
    ProjectData {
        standalone_notebook: true,
        standalone_canvas: false,
        notebooks: vec![NotebookDocument::new(name.clone(), content)],
        canvases: Vec::new(),
        organization: ProjectOrganization::default(),
        markdown: Vec::new(),
        assets: Default::default(),
        functions: FunctionsData::default(),
        version: FORMAT,
        id: persistent_id(),
        name,
        tables: Vec::new(),
        scripts: Vec::new(),
        rows: Vec::new(),
    }
}

pub(crate) fn kernel_input(
    project: &ProjectSession,
    notebook_id: &str,
    cell_id: &str,
) -> Result<(String, Option<PathBuf>), String> {
    let content = find(&project.data, notebook_id)?.content()?;
    if !is_python(content) {
        return Err("Este cuaderno usa un kernel distinto de Python".into());
    }
    let cell = content["cells"]
        .as_array()
        .and_then(|cells| {
            cells
                .iter()
                .find(|cell| cell["id"] == cell_id && cell["cell_type"] == "code")
        })
        .ok_or("No se encontró la celda de Python")?;
    let source = &cell["source"];
    let source = if let Some(source) = source.as_str() {
        source.to_string()
    } else {
        source
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .collect::<String>()
    };
    Ok((
        source,
        project
            .path
            .as_ref()
            .and_then(|path| path.parent())
            .map(Path::to_path_buf),
    ))
}

pub(super) fn is_python(content: &Value) -> bool {
    let metadata = &content["metadata"];
    metadata["language_info"]["name"]
        .as_str()
        .or_else(|| metadata["kernelspec"]["language"].as_str())
        .is_none_or(|language| language.eq_ignore_ascii_case("python"))
}

pub(super) fn find<'a>(data: &'a ProjectData, id: &str) -> Result<&'a NotebookDocument, String> {
    data.notebooks
        .iter()
        .find(|doc| doc.summary.id == id)
        .ok_or_else(|| "No se encontró el cuaderno".into())
}

#[tauri::command]
pub fn notebook_new(state: State<'_, WorkspaceState>) -> Result<ProjectSummary, String> {
    let project = ProjectSession::from_data(
        standalone("Cuaderno sin título".into(), empty()),
        None,
        true,
    )?;
    let summary = project.summary()?;
    registry(&state)?.push(Arc::new(ProjectHandle::new(project)));
    Ok(summary)
}

#[tauri::command]
pub async fn notebook_read(
    app: AppHandle,
    project_id: u64,
    notebook_id: String,
) -> Result<Arc<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = handle(&app.state::<WorkspaceState>(), project_id)?;
        let project = lock_project(&project)?;
        find(&project.data, &notebook_id)?
            .content
            .clone()
            .ok_or_else(|| "Falta el contenido del cuaderno".into())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn notebook_export(
    app: AppHandle,
    project_id: u64,
    notebook_id: String,
    path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);
        if !is_path(&path) {
            return Err("Guarda el cuaderno con la extensión .ipynb".into());
        }
        let _reservation = ProjectPathReservation::acquire(&path)?;
        let state = app.state::<WorkspaceState>();
        let key = canonical_key(&path);
        for project in registry(&state)?.iter() {
            if lock_project(project)?
                .path
                .as_deref()
                .is_some_and(|opened| canonical_key(opened) == key)
            {
                return Err("Este archivo está abierto en Tablune".into());
            }
        }
        let project = handle(&state, project_id)?;
        let content = find(&lock_project(&project)?.data, &notebook_id)?
            .content
            .clone()
            .ok_or("Falta el contenido del cuaderno")?;
        write_bytes_atomic(&path, &encode(&content)?)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_jupyter_cells_get_ids_and_keep_metadata_and_outputs() {
        let previous = json!({
            "nbformat": 4, "nbformat_minor": 4,
            "metadata": {"custom": {"theme": "dark"}},
            "cells": [{
                "cell_type": "code", "source": ["x = 42\n", "x"], "metadata": {"tags": ["result"]},
                "execution_count": 2, "outputs": [{
                    "output_type": "display_data", "data": {"text/plain": "42", "text/html": "<b>42</b>"},
                    "metadata": {}
                }]
            }]
        });
        let upgraded = parse(&serde_json::to_vec(&previous).unwrap()).unwrap();
        assert_eq!(upgraded["nbformat_minor"], 5);
        assert!(upgraded["cells"][0]["id"].is_string());
        assert_eq!(upgraded["metadata"], previous["metadata"]);
        assert_eq!(
            upgraded["cells"][0]["source"],
            previous["cells"][0]["source"]
        );
        assert_eq!(
            upgraded["cells"][0]["outputs"],
            previous["cells"][0]["outputs"]
        );
        assert_eq!(parse(&encode(&upgraded).unwrap()).unwrap(), upgraded);
    }

    #[test]
    fn standalone_notebook_round_trips_in_recovery_without_a_kernel() {
        let mut content = empty();
        content["cells"][0]["source"] = json!("print(42)");
        content["cells"][0]["outputs"] =
            json!([{"output_type": "stream", "name": "stdout", "text": "42\n"}]);
        let project =
            ProjectSession::from_data(standalone("Análisis".into(), content.clone()), None, true)
                .unwrap();
        let data = project.prepare_save().unwrap().data;
        let recovery = RecoveryProject::new(data, None);
        let mut decoded: RecoveryProject =
            serde_json::from_slice(&serde_json::to_vec(&recovery).unwrap()).unwrap();
        decoded.hydrate().unwrap();
        let reopened = ProjectSession::from_data(decoded.data, None, true).unwrap();
        let summary = reopened.summary().unwrap();
        assert!(summary.dirty);
        assert!(summary.standalone_notebook);
        assert_eq!(
            find(&reopened.data, &summary.notebooks[0].id)
                .unwrap()
                .content()
                .unwrap(),
            &content
        );
    }
}
