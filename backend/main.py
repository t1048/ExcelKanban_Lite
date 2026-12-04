# -*- coding: utf-8 -*-
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .gui_dialog import (
    load_exec_options,
    open_option_dialog,
    save_exec_options,
    show_error_dialog,
)
from .js_api import JsApi
from .task_store import ExcelAccessError, TaskStore
from .excel_watcher import start_excel_watcher

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EXCEL = REPO_ROOT / "data" / "task.xlsx"
DEFAULT_HTML = REPO_ROOT / "frontend" / "pages" / "index.html"


def resolve_excel_path(value) -> Path:
    """Excel パスを解決する。空ならリポジトリ同梱の data/task.xlsx、フォルダなら task.xlsx を補う。"""
    text = str(value or "").strip().strip('"')
    if not text:
        return DEFAULT_EXCEL
    path = Path(text).expanduser()
    if not path.is_absolute():
        cwd_candidate = (Path.cwd() / path).resolve()
        repo_candidate = (REPO_ROOT / path).resolve()
        # カレントに無く、リポジトリ基準なら親フォルダがある場合はそちらを使う
        if not cwd_candidate.exists() and not cwd_candidate.parent.exists() and repo_candidate.parent.exists():
            path = repo_candidate
        else:
            path = cwd_candidate
    if path.exists() and path.is_dir():
        path = path / "task.xlsx"
    elif not path.suffix:
        path = path.with_suffix(".xlsx")
    return path


def resolve_html_path(value) -> Path:
    text = str(value or "").strip().strip('"')
    candidates = []
    if text:
        path = Path(text).expanduser()
        candidates.append(path if path.is_absolute() else Path.cwd() / path)
        if not path.is_absolute():
            candidates.append(REPO_ROOT / path)
    candidates.append(DEFAULT_HTML)
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise FileNotFoundError(f"HTML が見つかりません: {text or DEFAULT_HTML}")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Excel Kanban backend")
    parser.add_argument("--excel", default=str(DEFAULT_EXCEL))
    parser.add_argument("--html", default=str(DEFAULT_HTML))
    parser.add_argument("--title", default="タスク・ボード")
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=800)
    parser.add_argument("--debug", action="store_true")
    parser.add_argument(
        "--sheet",
        default=None,
        help="Excel ファイルから読み込むシート名 (未指定時は先頭のシート)",
    )
    parser.add_argument(
        "--no-watch",
        action="store_true",
        help="Excel ファイルの変更監視を無効化します",
    )
    parser.add_argument(
        "--watch-polling",
        action="store_true",
        help="watchdog の PollingObserver を使用します (ネットワークドライブ等向け)",
    )
    parser.add_argument(
        "--watch-interval",
        type=float,
        default=1.0,
        help="PollingObserver 利用時の監視間隔（秒）",
    )
    parser.add_argument(
        "--watch-debounce",
        type=float,
        default=2.0,
        help="アプリ自身の保存直後に発生したイベントを無視する猶予時間（秒）",
    )
    parser.add_argument(
        "--config",
        default=None,
        help="起動オプションを保存する設定ファイルのパス (未指定時は ExecOption.json)",
    )
    parser.add_argument(
        "--no-gui",
        action="store_true",
        help="Tkinter による起動画面を表示せず、コマンドライン引数の値を使用します",
    )
    return parser, parser.parse_args(argv)


def main(argv=None):
    parser, args = parse_args(argv)

    gui_fields = [
        "excel",
        "html",
        "title",
        "width",
        "height",
        "debug",
        "sheet",
        "no_watch",
        "watch_polling",
        "watch_interval",
        "watch_debounce",
    ]

    config_path = (
        Path(args.config).expanduser().resolve()
        if args.config
        else Path(__file__).with_name("ExecOption.json")
    )

    defaults = parser.parse_args([])
    current_options = {field: getattr(args, field) for field in gui_fields}
    stored_options = load_exec_options(config_path)

    for field in gui_fields:
        if field in stored_options:
            default_value = getattr(defaults, field)
            current_value = getattr(args, field)
            if current_value == default_value:
                current_options[field] = stored_options[field]

    store = None
    html_path = None
    while store is None:
        if not args.no_gui:
            try:
                selected_options = open_option_dialog(current_options)
            except ImportError:
                print("[kanban] tkinter が利用できないため起動画面を省略します。")
                args.no_gui = True
                continue
            if selected_options is None:
                print("[kanban] 起動がキャンセルされました。")
                return
            save_exec_options(config_path, selected_options)
            current_options = dict(selected_options)
            for field in gui_fields:
                setattr(args, field, selected_options[field])
        else:
            for field in gui_fields:
                setattr(args, field, current_options[field])

        args.sheet = (args.sheet or "").strip() or None
        try:
            excel_path = resolve_excel_path(args.excel)
            html_path = resolve_html_path(args.html)
            store = TaskStore(excel_path, sheet_name=args.sheet)
        except (ExcelAccessError, FileNotFoundError, OSError, ValueError) as exc:
            show_error_dialog("起動できませんでした", str(exc))
            if args.no_gui:
                sys.exit(1)
            # 設定画面に戻って選び直してもらう
            continue

    import webview  # GUI ライブラリは実際に起動するときだけ読み込む

    api = JsApi(store)

    window = webview.create_window(
        title=args.title,
        url=html_path.as_uri(),
        width=args.width,
        height=args.height,
        js_api=api,
    )

    def bootstrap_file_watcher():  # pragma: no cover - runtime behaviour
        if args.no_watch:
            print("[kanban] File watcher disabled via --no-watch option.")
            return

        observer = start_excel_watcher(
            window,
            store,
            debounce_seconds=max(0.0, float(args.watch_debounce)),
            use_polling=args.watch_polling,
            poll_interval=float(args.watch_interval),
        )
        if observer is None:
            return

        def _stop_observer():
            try:
                observer.stop()
                observer.join(timeout=5)
                print("[kanban] Excel watcher stopped.")
            except Exception:
                pass

        events = getattr(window, "events", None)
        if events is not None and hasattr(events, "closed"):
            events.closed += _stop_observer

    def _confirm_close():  # pragma: no cover - runtime behaviour
        # 未保存の変更があるまま閉じて消えてしまうのを防ぐ
        if not store.has_unsaved_changes():
            return True
        try:
            return bool(
                window.create_confirmation_dialog(
                    "未保存の変更があります",
                    "Excel に保存していない変更があります。保存せずに閉じますか？",
                )
            )
        except Exception:
            return True

    events = getattr(window, "events", None)
    if events is not None and hasattr(events, "closing"):
        events.closing += _confirm_close

    start_kwargs = dict(
        func=bootstrap_file_watcher,
        debug=args.debug,
        http_server=False,
        private_mode=False,
    )
    if sys.platform.startswith("win"):
        start_kwargs["gui"] = "edgechromium"
    webview.start(**start_kwargs)


if __name__ == "__main__":
    main()
