use super::{DocumentSession, EditRecord, HISTORY_BYTES, InternalOp};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};
use tablune_history::Change;

type Sizes = Arc<BTreeMap<usize, u32>>;
const SIZING_ENTRY_BYTES: usize = 32;

#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GridSizing {
    column_widths: Sizes,
    row_heights: Sizes,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResizeAxis {
    Column,
    Row,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DimensionSize {
    index: usize,
    size: Option<u32>,
}

#[derive(Debug, Clone)]
pub(super) struct SizingChange {
    columns: Option<Change<Sizes>>,
    rows: Option<Change<Sizes>>,
}

impl GridSizing {
    fn change_to(&self, next: Self) -> Option<SizingChange> {
        let change = |before: &Sizes, after: Sizes| {
            (*before != after).then(|| Change {
                before: before.clone(),
                after,
            })
        };
        let columns = change(&self.column_widths, next.column_widths);
        let rows = change(&self.row_heights, next.row_heights);
        (columns.is_some() || rows.is_some()).then_some(SizingChange { columns, rows })
    }

    pub(super) fn clear(&mut self, axis: Option<ResizeAxis>) {
        if !matches!(axis, Some(ResizeAxis::Row)) {
            self.column_widths = Sizes::default();
        }
        if !matches!(axis, Some(ResizeAxis::Column)) {
            self.row_heights = Sizes::default();
        }
    }

    pub(super) fn without(&self, axis: Option<ResizeAxis>) -> Option<SizingChange> {
        let mut next = self.clone();
        next.clear(axis);
        self.change_to(next)
    }
}

impl SizingChange {
    pub(super) fn apply(&self, sizing: &mut GridSizing, forward: bool) {
        for (change, sizes) in [
            (&self.columns, &mut sizing.column_widths),
            (&self.rows, &mut sizing.row_heights),
        ] {
            if let Some(change) = change {
                *sizes = if forward {
                    change.after.clone()
                } else {
                    change.before.clone()
                };
            }
        }
    }

    pub(super) fn estimated_bytes(&self) -> usize {
        [&self.columns, &self.rows]
            .into_iter()
            .flatten()
            .map(|change| (change.before.len() + change.after.len()) * SIZING_ENTRY_BYTES)
            .sum()
    }
}

impl DocumentSession {
    pub(super) fn sizing_in_view(&self) -> GridSizing {
        let sizing = &self.grid_sizing;
        if sizing.row_heights.is_empty() {
            return sizing.clone();
        }
        if self.view.filters.is_empty() && self.view.sorts.is_empty() && !self.header_enabled {
            return sizing.clone();
        }
        let first_blank = self.source_row_for_view(self.visible_rows.len());
        let visible_heights = self
            .visible_rows
            .iter()
            .enumerate()
            .filter_map(|(index, source)| {
                sizing
                    .row_heights
                    .get(source)
                    .map(|&height| (index, height))
            });
        let blank_heights = sizing
            .row_heights
            .range(first_blank..)
            .map(|(&source, &height)| (self.visible_rows.len() + source - first_blank, height));
        GridSizing {
            column_widths: sizing.column_widths.clone(),
            row_heights: Arc::new(visible_heights.chain(blank_heights).collect()),
        }
    }

    pub(super) fn resize_grid(
        &mut self,
        axis: ResizeAxis,
        sizes: Vec<DimensionSize>,
        view_revision: u64,
    ) -> Result<(), String> {
        if view_revision != self.view_revision {
            return Err(
                "La vista cambió durante el arrastre. Vuelve a seleccionar los encabezados.".into(),
            );
        }
        if sizes
            .iter()
            .any(|&DimensionSize { index, size }| match axis {
                ResizeAxis::Column => {
                    index >= 100_000 || size.is_some_and(|size| !(48..=600).contains(&size))
                }
                // Wrapped rows can already be taller than the regular manual limit.
                ResizeAxis::Row => index >= 10_000_000 || size.is_some_and(|size| size < 20),
            })
        {
            return Err("El rango o la medida está fuera de los límites de la hoja.".into());
        }
        if sizes.len() > HISTORY_BYTES / SIZING_ENTRY_BYTES {
            return Err("El cambio de tamaño excede el límite del historial de deshacer.".into());
        }
        let mut next = self.grid_sizing.clone();
        let overrides = match axis {
            ResizeAxis::Column => &mut next.column_widths,
            ResizeAxis::Row => &mut next.row_heights,
        };
        let overrides = Arc::make_mut(overrides);
        for DimensionSize { index, size } in sizes {
            let (key, size) = match axis {
                ResizeAxis::Column => (index, size.filter(|&size| size != 160)),
                ResizeAxis::Row => (self.source_row_for_view(index), size),
            };
            match size {
                Some(size) => {
                    overrides.insert(key, size);
                }
                None => {
                    overrides.remove(&key);
                }
            }
        }
        self.commit_sizing(self.grid_sizing.change_to(next))
    }

    pub(super) fn commit_sizing(&mut self, sizing: Option<SizingChange>) -> Result<(), String> {
        if sizing.is_none() {
            return Ok(());
        }
        self.commit(
            EditRecord {
                sheet: None,
                sizing,
                forward: InternalOp::SizingOnly,
                inverse: InternalOp::SizingOnly,
                column_state: None,
            },
            0,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{CellInput, ColumnType, EditCommand, SortDirection, SortSpec};

    fn resize(session: &mut DocumentSession, axis: ResizeAxis, sizes: &[(usize, u32)]) {
        let command = EditCommand::ResizeGrid {
            axis,
            sizes: sizes
                .iter()
                .map(|&(index, size)| DimensionSize {
                    index,
                    size: Some(size),
                })
                .collect(),
            view_revision: session.view_revision,
        };
        session.apply_edit(command, session.revision).unwrap();
    }

    #[test]
    fn resize_command_accepts_distinct_sizes_from_the_webview() {
        let mut session = DocumentSession::default();
        let payload = serde_json::json!({
            "kind": "resizeGrid", "axis": "column", "viewRevision": session.view_revision,
            "sizes": [{"index": 0, "size": 150}, {"index": 1, "size": 250}],
        });
        let command = serde_json::from_str(&payload.to_string()).unwrap();
        session.apply_edit(command, session.revision).unwrap();
        assert_eq!(
            *session.sizing_in_view().column_widths,
            BTreeMap::from([(0, 150), (1, 250)])
        );
    }

    #[test]
    fn grouped_resizing_shares_the_history_with_cell_edits() {
        for (axis, before, after) in [
            (ResizeAxis::Column, [120, 200], [150, 250]),
            (ResizeAxis::Row, [40, 80], [50, 100]),
        ] {
            let mut session = DocumentSession::default();
            let visible_sizes = |session: &DocumentSession| {
                let view = session.summary().grid_sizing;
                match axis {
                    ResizeAxis::Column => view.column_widths,
                    ResizeAxis::Row => view.row_heights,
                }
            };
            let revision = session.revision;
            let view_revision = session.view_revision;
            resize(&mut session, axis, &[(0, before[0])]);
            resize(&mut session, axis, &[(1, before[1])]);
            resize(&mut session, axis, &[(0, after[0]), (1, after[1])]);
            let new_sizes = BTreeMap::from([(0, after[0]), (1, after[1])]);
            assert_eq!(*visible_sizes(&session), new_sizes);
            assert!(session.summary().can_undo);
            assert!(!session.summary().dirty);
            assert_eq!(session.revision, revision);
            assert_eq!(session.view_revision, view_revision);

            session
                .apply_edit(
                    EditCommand::SetCells {
                        cells: vec![CellInput {
                            row: 0,
                            column: 0,
                            value: "ejemplo".into(),
                        }],
                    },
                    revision,
                )
                .unwrap();
            session.undo().unwrap();
            assert_eq!(session.raw_cell(0, 0), "");
            assert_eq!(*visible_sizes(&session), new_sizes);
            session.undo().unwrap();
            assert_eq!(
                *visible_sizes(&session),
                BTreeMap::from([(0, before[0]), (1, before[1])])
            );
            session.redo().unwrap();
            assert_eq!(*visible_sizes(&session), new_sizes);
            assert_eq!(session.raw_cell(0, 0), "");
        }
    }

    #[test]
    fn displayed_rows_map_to_sources_and_stale_drags_are_rejected() {
        let mut session = DocumentSession::default();
        session
            .edit_cells(vec![
                CellInput {
                    row: 0,
                    column: 0,
                    value: "Z".into(),
                },
                CellInput {
                    row: 1,
                    column: 0,
                    value: "A".into(),
                },
            ])
            .unwrap();
        let view_revision = session.view_revision;
        session.view.sorts.push(SortSpec {
            column: 0,
            direction: SortDirection::Ascending,
            column_type: ColumnType::Text,
        });
        session.rebuild_view();
        assert!(
            session
                .apply_edit(
                    EditCommand::ResizeGrid {
                        axis: ResizeAxis::Row,
                        sizes: vec![
                            DimensionSize {
                                index: 0,
                                size: Some(70)
                            },
                            DimensionSize {
                                index: 1,
                                size: Some(80)
                            }
                        ],
                        view_revision
                    },
                    session.revision
                )
                .is_err()
        );
        assert!(session.sizing_in_view().row_heights.is_empty());

        resize(&mut session, ResizeAxis::Row, &[(0, 38)]);
        resize(&mut session, ResizeAxis::Row, &[(1, 48), (2, 48)]);
        assert_eq!(
            *session.grid_sizing.row_heights,
            BTreeMap::from([(0, 48), (1, 38), (2, 48)])
        );
        assert_eq!(
            *session.sizing_in_view().row_heights,
            BTreeMap::from([(0, 38), (1, 48), (2, 48)])
        );
    }

    #[test]
    fn blank_rows_in_an_empty_csv_with_headers_use_the_displayed_indices() {
        let mut session = DocumentSession {
            header_enabled: true,
            ..Default::default()
        };
        resize(&mut session, ResizeAxis::Row, &[(0, 55), (1, 55)]);
        assert_eq!(
            *session.sizing_in_view().row_heights,
            BTreeMap::from([(0, 55), (1, 55)])
        );
    }

    #[test]
    fn inserting_and_undoing_a_row_restores_the_affected_sizes() {
        let mut session = DocumentSession::default();
        resize(&mut session, ResizeAxis::Row, &[(0, 50), (1, 50)]);
        resize(&mut session, ResizeAxis::Column, &[(0, 150), (1, 150)]);
        session
            .apply_edit(
                EditCommand::InsertRows { index: 0, count: 1 },
                session.revision,
            )
            .unwrap();
        assert!(session.sizing_in_view().row_heights.is_empty());
        assert_eq!(
            *session.sizing_in_view().column_widths,
            BTreeMap::from([(0, 150), (1, 150)])
        );
        session.undo().unwrap();
        assert_eq!(
            *session.sizing_in_view().row_heights,
            BTreeMap::from([(0, 50), (1, 50)])
        );
    }
}
