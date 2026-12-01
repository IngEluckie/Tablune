use super::{
    CellInput, CellRange, DocumentSession, HISTORY_BYTES, formulas, parse_date,
    sheets::SheetCellInput,
};
use chrono::{Datelike, NaiveDate, TimeDelta};
use formulas::{CellType, Shift};

impl DocumentSession {
    pub(super) fn fill_cells(
        &mut self,
        source: CellRange,
        range: CellRange,
        view_revision: u64,
        alternate: bool,
    ) -> Result<(), String> {
        if view_revision != self.view_revision {
            return Err(
                "La vista cambió durante el relleno. Selecciona de nuevo las celdas.".into(),
            );
        }
        let vertical =
            source.start_column == range.start_column && source.end_column == range.end_column;
        let horizontal = source.start_row == range.start_row && source.end_row == range.end_row;
        if source.start_row > source.end_row
            || source.start_column > source.end_column
            || !range.encloses(&source)
            || vertical == horizontal
            || (vertical && source.start_row != range.start_row && source.end_row != range.end_row)
            || (horizontal
                && source.start_column != range.start_column
                && source.end_column != range.end_column)
            || range.end_row >= 10_000_000
            || range.end_column >= 100_000
        {
            return Err("Selecciona un rango contiguo para rellenar en una sola dirección.".into());
        }
        let area = (range.end_row - range.start_row + 1)
            .saturating_mul(range.end_column - range.start_column + 1);
        // Each changed cell needs space for its old and new values in the edit history.
        if area > HISTORY_BYTES / 64 {
            return Err("El rango de relleno excede el límite de deshacer.".into());
        }
        if self
            .sheet
            .merges
            .iter()
            .any(|merged| merged.intersects(&range))
        {
            return Err("Selecciona un rango sin celdas combinadas para rellenar.".into());
        }

        let (start, end, fill_start, fill_end, lanes) = if vertical {
            (
                source.start_row,
                source.end_row,
                range.start_row,
                range.end_row,
                source.start_column..=source.end_column,
            )
        } else {
            (
                source.start_column,
                source.end_column,
                range.start_column,
                range.end_column,
                source.start_row..=source.end_row,
            )
        };
        let coordinates = |along, across| {
            let (row, column) = if vertical {
                (along, across)
            } else {
                (across, along)
            };
            (self.source_row_for_view(row), column)
        };
        let mut cells = Vec::new();
        for lane in lanes {
            let seeds: Vec<_> = (start..=end)
                .map(|along| {
                    let (row, column) = coordinates(along, lane);
                    let key = formulas::key((row, column));
                    (
                        row,
                        column,
                        self.raw_cell(row, column),
                        self.sheet.cells.get(&key),
                        self.sheet.styles.get(&key),
                    )
                })
                .collect();
            let values: Vec<_> = seeds.iter().map(|(_, _, raw, _, _)| *raw).collect();
            let can_infer = seeds.iter().all(|(_, _, raw, meta, _)| {
                !raw.starts_with(['=', '\''])
                    && !meta.is_some_and(|meta| {
                        meta.image.is_some() || meta.cell_type == CellType::Boolean
                    })
            });
            let can_infer_number = seeds.iter().all(|(_, _, _, meta, _)| {
                !meta.is_some_and(|meta| meta.cell_type == CellType::Text)
            });
            let series = if can_infer {
                infer_series(&values, can_infer_number, alternate)
            } else {
                None
            };
            for along in (fill_start..start).chain(end + 1..=fill_end) {
                let offset = along as i64 - start as i64;
                let (seed_row, seed_col, raw, meta, style) =
                    seeds[offset.rem_euclid(seeds.len() as i64) as usize];
                let (row, column) = coordinates(along, lane);
                if row >= 10_000_000 {
                    return Err("El relleno excede el tamaño de la hoja.".into());
                }
                let value = if meta.is_some_and(|meta| meta.formula) {
                    formulas::shift_formula(
                        raw,
                        Shift::Copy {
                            rows: row as isize - seed_row as isize,
                            columns: column as isize - seed_col as isize,
                        },
                    )
                } else {
                    series
                        .as_ref()
                        .and_then(|generate| generate(offset))
                        .unwrap_or_else(|| raw.into())
                };
                cells.push(SheetCellInput {
                    row,
                    column,
                    value,
                    literal: !meta.is_some_and(|meta| meta.formula || meta.escaped),
                    cell_type: Some(meta.map_or(CellType::Auto, |meta| meta.cell_type)),
                    image: meta.and_then(|meta| meta.image.clone()),
                    style: Some(style.cloned().unwrap_or_default()),
                });
            }
        }
        if self.project_id.is_some() {
            self.edit_sheet_cells(cells)
        } else {
            self.edit_cells(
                cells
                    .into_iter()
                    .map(|cell| CellInput {
                        row: cell.row,
                        column: cell.column,
                        value: cell.value,
                    })
                    .collect(),
            )
        }
    }
}

type Series<'a> = Box<dyn Fn(i64) -> Option<String> + 'a>;

fn infer_series<'a>(
    values: &[&'a str],
    allow_numbers: bool,
    alternate: bool,
) -> Option<Series<'a>> {
    let numbers = allow_numbers && (values.len() == 1) == alternate;
    if numbers {
        if let Some(series) = number_series(values) {
            return Some(series);
        }
    }
    // Alt switches between copying and filling a recognizable series.
    if alternate {
        return None;
    }
    date_series(values)
        .or_else(|| name_series(values))
        .or_else(|| numbered_text_series(values))
}

fn integer_step(values: &[i128]) -> Option<i128> {
    let Some(second) = values.get(1) else {
        return Some(1);
    };
    let step = second.checked_sub(values[0])?;
    values
        .windows(2)
        .all(|pair| pair[1].checked_sub(pair[0]) == Some(step))
        .then_some(step)
}

fn number_series(values: &[&str]) -> Option<Series<'static>> {
    if values.iter().any(|raw| {
        let integer = raw
            .trim_start_matches(['+', '-'])
            .split(['.', 'e', 'E'])
            .next()
            .unwrap_or("");
        integer.len() > 1 && integer.starts_with('0')
    }) {
        return None;
    }
    if let Some(integers) = values
        .iter()
        .map(|raw| raw.parse::<i128>().ok())
        .collect::<Option<Vec<_>>>()
    {
        let first = integers[0];
        let step = integer_step(&integers)?;
        return Some(Box::new(move |index| {
            Some(
                first
                    .checked_add(step.checked_mul(index.into())?)?
                    .to_string(),
            )
        }));
    }
    let numbers: Vec<f64> = values
        .iter()
        .map(|raw| raw.parse::<f64>().ok().filter(|n| n.is_finite()))
        .collect::<Option<_>>()?;
    let first = numbers[0];
    let step = numbers.get(1).map_or(1.0, |second| second - first);
    if !step.is_finite()
        || !numbers.iter().enumerate().all(|(index, value)| {
            let expected = step.mul_add(index as f64, first);
            (value - expected).abs()
                <= 8.0 * f64::EPSILON * value.abs().max(first.abs()).max(expected.abs())
        })
    {
        return None;
    }
    Some(Box::new(move |index| {
        let value = step.mul_add(index as f64, first);
        // Round off floating-point artifacts such as 0.30000000000000004.
        let value = format!("{value:.14e}").parse::<f64>().ok()?;
        value.is_finite().then(|| value.to_string())
    }))
}

fn date_series(values: &[&str]) -> Option<Series<'static>> {
    let dates: Vec<_> = values
        .iter()
        .map(|raw| {
            let (year, month, day) = parse_date(raw)?;
            NaiveDate::from_ymd_opt(year, month, day)
        })
        .collect::<Option<_>>()?;
    let first = dates[0];
    let days: Vec<_> = dates
        .iter()
        .map(|date| i128::from((*date - first).num_days()))
        .collect();
    let step = i64::try_from(integer_step(&days)?).ok()?;
    Some(Box::new(move |index| {
        let date = first.checked_add_signed(TimeDelta::try_days(step.checked_mul(index)?)?)?;
        (0..=9999)
            .contains(&date.year())
            .then(|| format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()))
    }))
}

const CALENDAR_NAMES: &[&[&str]] = &[
    &[
        "lunes",
        "martes",
        "miércoles",
        "jueves",
        "viernes",
        "sábado",
        "domingo",
    ],
    &[
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    ],
    &[
        "enero",
        "febrero",
        "marzo",
        "abril",
        "mayo",
        "junio",
        "julio",
        "agosto",
        "septiembre",
        "octubre",
        "noviembre",
        "diciembre",
    ],
    &[
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ],
];

fn name_series<'a>(values: &[&'a str]) -> Option<Series<'a>> {
    let words: Vec<_> = values.iter().map(|word| word.to_lowercase()).collect();
    for &names in CALENDAR_NAMES {
        let Some(positions) = words
            .iter()
            .map(|word| {
                names
                    .iter()
                    .position(|name| *name == word)
                    .map(|i| i as i64)
            })
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        let count = names.len() as i64;
        let start = positions[0];
        let step = positions.get(1).map_or(1, |second| second - start);
        if positions
            .iter()
            .enumerate()
            .any(|(index, position)| (start + step * index as i64).rem_euclid(count) != *position)
        {
            continue;
        }
        let first = values[0];
        return Some(Box::new(move |index| {
            let word = names[(start + step * index).rem_euclid(count) as usize];
            Some(if first == first.to_uppercase() {
                word.to_uppercase()
            } else if first.starts_with(char::is_uppercase) {
                let mut chars = word.chars();
                chars.next()?.to_uppercase().chain(chars).collect()
            } else {
                word.into()
            })
        }));
    }
    None
}

fn numbered_text_series<'a>(values: &[&'a str]) -> Option<Series<'a>> {
    let prefix = values[0].trim_end_matches(|c: char| c.is_ascii_digit());
    if values[0].parse::<f64>().is_ok()
        || !prefix.chars().any(char::is_alphabetic)
        || prefix.ends_with(['.', ','])
    {
        return None;
    }
    let digits: Vec<_> = values
        .iter()
        .map(|raw| raw.strip_prefix(prefix))
        .collect::<Option<_>>()?;
    let numbers: Vec<i128> = digits
        .iter()
        .map(|digits| {
            digits
                .bytes()
                .all(|byte| byte.is_ascii_digit())
                .then(|| digits.parse().ok())
                .flatten()
        })
        .collect::<Option<_>>()?;
    let start = numbers[0];
    let step = integer_step(&numbers)?;
    let width = digits
        .iter()
        .filter(|digits| digits.starts_with('0'))
        .map(|digits| digits.len())
        .max()
        .unwrap_or(0);
    Some(Box::new(move |index| {
        let number = start.checked_add(step.checked_mul(index.into())?)?;
        let sign = if number < 0 { "-" } else { "" };
        Some(format!("{prefix}{sign}{:0width$}", number.unsigned_abs()))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{ColumnType, EditCommand, SortDirection, SortSpec, styles::CellStyle};

    fn range(
        start_row: usize,
        end_row: usize,
        start_column: usize,
        end_column: usize,
    ) -> CellRange {
        CellRange {
            start_row,
            end_row,
            start_column,
            end_column,
        }
    }

    fn fill(session: &mut DocumentSession, source: CellRange, range: CellRange, alternate: bool) {
        session
            .apply_edit(
                EditCommand::FillCells {
                    source,
                    range,
                    view_revision: session.view_revision,
                    alternate,
                },
                session.revision,
            )
            .unwrap();
    }

    #[test]
    fn continues_each_column_and_undoes_a_fill_as_one_edit() {
        let mut session = DocumentSession::default();
        session
            .edit_cells(vec![
                CellInput {
                    row: 0,
                    column: 0,
                    value: "2".into(),
                },
                CellInput {
                    row: 1,
                    column: 0,
                    value: "4".into(),
                },
                CellInput {
                    row: 0,
                    column: 1,
                    value: "A".into(),
                },
                CellInput {
                    row: 1,
                    column: 1,
                    value: "B".into(),
                },
                CellInput {
                    row: 2,
                    column: 0,
                    value: "original".into(),
                },
            ])
            .unwrap();
        fill(&mut session, range(0, 1, 0, 1), range(0, 3, 0, 1), false);
        assert_eq!(session.document.rows()[2], ["6", "A"]);
        assert_eq!(session.document.rows()[3], ["8", "B"]);
        session.undo().unwrap();
        assert_eq!(session.document.row_count(), 3);
        assert_eq!(session.document.rows()[2], ["original"]);
        session.redo().unwrap();
        assert_eq!(session.document.rows()[3], ["8", "B"]);
    }

    #[test]
    fn shifts_formulas_left_and_copies_formatting_and_literals() {
        let mut session = DocumentSession {
            project_id: Some(1),
            ..DocumentSession::default()
        };
        let bold = CellStyle {
            bold: true,
            ..CellStyle::default()
        };
        session
            .edit_sheet_cells(vec![
                SheetCellInput {
                    row: 1,
                    column: 2,
                    value: "=B2+$B2+B$1+$C$3".into(),
                    literal: false,
                    cell_type: None,
                    style: Some(bold.clone()),
                    image: None,
                },
                SheetCellInput {
                    row: 2,
                    column: 2,
                    value: "=B2".into(),
                    literal: true,
                    cell_type: Some(CellType::Text),
                    style: None,
                    image: None,
                },
            ])
            .unwrap();
        fill(&mut session, range(1, 2, 2, 2), range(1, 2, 1, 2), false);
        let formula = session.cell_info(1, 1);
        assert_eq!(formula.source, "=A2+$B2+A$1+$C$3");
        assert!(formula.formula && formula.pending);
        assert_eq!(formula.style, bold);
        let literal = session.cell_info(2, 1);
        assert_eq!(literal.source, "=B2");
        assert_eq!(literal.cell_type, CellType::Text);
        assert!(!literal.formula);
    }

    #[test]
    fn uses_view_coordinates_and_rejects_a_stale_sort() {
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
                CellInput {
                    row: 0,
                    column: 1,
                    value: "old".into(),
                },
                CellInput {
                    row: 1,
                    column: 1,
                    value: "nuevo".into(),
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
        let source = range(0, 0, 1, 1);
        let destination = range(0, 1, 1, 1);
        assert!(
            session
                .apply_edit(
                    EditCommand::FillCells {
                        source,
                        range: destination,
                        view_revision,
                        alternate: false
                    },
                    session.revision
                )
                .is_err()
        );
        assert_eq!(session.raw_cell(0, 1), "old");
        fill(&mut session, source, destination, false);
        assert_eq!(session.raw_cell(0, 1), "nuevo");
        assert_eq!(session.raw_cell(1, 1), "nuevo");
    }

    #[test]
    fn handles_decimals_dates_and_numbered_text_in_both_directions() {
        for (seeds, alternate, offset, expected) in [
            (&["0.1", "0.2"][..], false, 2, "0.3"),
            (&["2"][..], true, -1, "1"),
            (&["2024-02-28"][..], false, 1, "2024-02-29"),
            (&["2024-03-02", "2024-03-04"][..], false, -1, "2024-02-29"),
            (&["Viernes", "Domingo"][..], false, 2, "Martes"),
            (&["DICIEMBRE"][..], false, 1, "ENERO"),
            (
                &["Artículo 007", "Artículo 010"][..],
                false,
                -1,
                "Artículo 004",
            ),
        ] {
            assert_eq!(
                infer_series(seeds, true, alternate).unwrap()(offset).as_deref(),
                Some(expected)
            );
        }
        for (seeds, alternate) in [
            (&["399"][..], false),
            (&["$399.00"][..], false),
            (&["7e3"][..], false),
            (&["1", "4", "2"][..], false),
            (&["2", "4"][..], true),
            (&["Lunes"][..], true),
        ] {
            assert!(infer_series(seeds, true, alternate).is_none(), "{seeds:?}");
        }
    }
}
