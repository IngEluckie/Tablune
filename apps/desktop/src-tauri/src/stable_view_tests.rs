use super::*;

fn document(project: bool, header: bool) -> DocumentSession {
    let mut rows: Vec<_> = (0..12)
        .map(|i| vec![i.to_string(), format!("Row {i}")])
        .collect();
    if header {
        rows.insert(0, vec!["Value".into(), "Description".into()]);
    }
    let mut session = DocumentSession {
        document: TableDocument::from_rows(rows),
        project_id: project.then_some(1),
        header_enabled: header,
        ..Default::default()
    };
    session.ensure_row_ids();
    session.rebuild_view();
    session
}

fn write(s: &mut DocumentSession, row: usize, column: usize, value: &str) {
    let command = if s.project_id.is_some() {
        EditCommand::SetSheetCells {
            cells: vec![sheets::SheetCellInput {
                row,
                column,
                value: value.into(),
                style: None,
                image: None,
                literal: false,
                cell_type: None,
            }],
        }
    } else {
        EditCommand::SetCells {
            cells: vec![CellInput {
                row,
                column,
                value: value.into(),
            }],
        }
    };
    s.apply_edit(command, s.revision).unwrap();
}

fn sort(s: &mut DocumentSession) {
    s.view.sorts = vec![SortSpec {
        column: 0,
        direction: SortDirection::Descending,
        column_type: ColumnType::Number,
    }];
    s.rebuild_view();
}

fn filter(s: &mut DocumentSession, minimum: &str) {
    s.view.filters = vec![FilterSpec {
        column: 0,
        operator: "greaterThan".into(),
        value: minimum.into(),
        second_value: String::new(),
        values: Vec::new(),
        column_type: ColumnType::Number,
        case_sensitive: false,
    }];
    s.rebuild_view();
}

#[test]
fn rows_thirteen_and_fourteen_are_editable_without_clearing_a_view() {
    for (project, header) in [(true, false), (false, false), (false, true)] {
        let mut s = document(project, header);
        let original = s.document.rows().to_vec();
        let first_new = s.document.row_count();
        assert_eq!(s.summary().visible_row_count, 12);
        assert_eq!(s.source_row_for_view(12), first_new);
        write(&mut s, first_new, 2, "Fila 13");
        assert_eq!(s.source_row_for_view(13), first_new + 1);
        write(&mut s, first_new + 1, 2, "Fila 14");
        let window = s.grid_window(12, 2, 2, 1);
        assert_eq!(window.rows[0].source_row, first_new);
        assert_eq!(window.rows[0].cells, vec!["Fila 13"]);
        assert_eq!(window.rows[1].cells, vec!["Fila 14"]);
        assert_eq!(&s.document.rows()[..first_new], original);
        s.undo().unwrap();
        assert_eq!(s.document.row_count(), first_new + 1);
        s.redo().unwrap();
        assert_eq!(s.raw_cell(first_new + 1, 2), "Fila 14");
    }
}

#[test]
fn sorted_existing_and_new_rows_stay_in_place_until_the_view_is_applied_again() {
    for (project, header) in [(true, false), (false, false), (false, true)] {
        let mut s = document(project, header);
        sort(&mut s);
        let order = s.visible_rows.clone();
        let revision = s.view_revision;
        let ids = s.row_ids.clone();
        write(&mut s, order[0], 0, "-1");
        assert_eq!(s.visible_rows, order);
        let new_row = s.source_row_for_view(order.len());
        write(&mut s, new_row, 0, "999");
        write(&mut s, new_row, 2, "Segunda celda de la misma fila");
        assert_eq!(&s.visible_rows[..order.len()], order);
        assert_eq!(s.visible_rows.last(), Some(&new_row));
        assert_eq!(&s.row_ids[..ids.len()], ids);
        assert_eq!(s.view_revision, revision);
        assert_eq!(
            s.grid_window(order.len(), 1, 0, 3).rows[0].cells[2],
            "Segunda celda de la misma fila"
        );
        s.rebuild_view();
        assert_eq!(s.visible_rows[0], new_row);
        assert_eq!(s.visible_rows.last(), order.first());
    }
}

#[test]
fn filtered_rows_remain_visible_while_editing_and_new_rows_never_overwrite_hidden_rows() {
    for project in [false, true] {
        let mut s = document(project, false);
        sort(&mut s);
        filter(&mut s, "5");
        let order = s.visible_rows.clone();
        let revision = s.view_revision;
        let new_row = s.source_row_for_view(order.len());
        assert_eq!(new_row, 12);
        write(&mut s, new_row, 2, "Fila incompleta");
        write(&mut s, new_row, 0, "1"); // Does not match the filter, but must stay visible.
        write(&mut s, order[0], 0, "-10");
        assert_eq!(&s.visible_rows[..order.len()], order);
        assert_eq!(s.visible_rows.last(), Some(&new_row));
        assert_eq!(s.source_row_for_view(order.len() + 1), 13);
        assert_eq!(s.raw_cell(5, 0), "5");
        assert_eq!(s.view_revision, revision);
        s.rebuild_view();
        assert!(!s.visible_rows.contains(&new_row));
        assert!(!s.visible_rows.contains(&order[0]));
        assert_eq!(s.raw_cell(new_row, 2), "Fila incompleta");
    }
}

#[test]
fn empty_filtered_views_support_gaps_new_rows_and_undo_redo() {
    let mut s = document(true, false);
    filter(&mut s, "99");
    assert!(s.visible_rows.is_empty());
    assert_eq!(s.source_row_for_view(0), 12);
    let new_row = s.source_row_for_view(14);
    assert_eq!(new_row, 26);
    assert_eq!(s.grid_window(14, 1, 2, 1).rows[0].source_row, new_row);
    assert_eq!(s.document.row_count(), 12); // Reading a virtual row never creates data.
    write(&mut s, new_row, 2, "Después de filas vacías");
    assert_eq!(s.visible_rows, (12..27).collect::<Vec<_>>());
    assert_eq!(s.source_row_for_view(14), new_row);
    assert_eq!(s.raw_cell(11, 0), "11");
    s.undo().unwrap();
    assert_eq!(s.document.row_count(), 12);
    assert!(s.visible_rows.is_empty());
    s.redo().unwrap();
    assert_eq!(s.source_row_for_view(14), new_row);
    assert_eq!(s.raw_cell(new_row, 2), "Después de filas vacías");
}

#[test]
fn undo_after_an_explicit_resort_invalidates_changed_row_coordinates() {
    let mut s = document(true, false);
    sort(&mut s);
    write(&mut s, 12, 0, "999");
    s.rebuild_view();
    assert_eq!(s.visible_rows[0], 12);
    let revision = s.view_revision;
    s.undo().unwrap();
    assert_eq!(s.visible_rows[0], 11);
    assert!(s.view_revision > revision);
}

#[test]
fn formula_results_do_not_reorder_rows_in_the_background() {
    let mut s = document(true, false);
    write(&mut s, 0, 0, "=1");
    write(&mut s, 1, 0, "=2");
    calculation::calculate_for_test(&mut s, "");
    sort(&mut s);
    let order = s.visible_rows.clone();
    let revision = s.view_revision;
    write(&mut s, 0, 0, "=100");
    calculation::calculate_for_test(&mut s, "");
    assert_eq!(s.cell_value(0, 0), "100");
    assert_eq!(s.visible_rows, order);
    assert_eq!(s.view_revision, revision);
    s.rebuild_view();
    assert_eq!(s.visible_rows[0], 0);
}
