// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM SVG icon factory shared by the Stratomicon App Shell and UI plugins.
 */

const ICON_TEMPLATE_CACHE = new WeakMap();
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export const ICON_DEFINITIONS = new Map([
    [
        "align-center",
        [
            ["line", { x1: "4", x2: "20", y1: "6", y2: "6" }],
            ["line", { x1: "7", x2: "17", y1: "12", y2: "12" }],
            ["line", { x1: "5", x2: "19", y1: "18", y2: "18" }],
        ],
    ],
    [
        "align-left",
        [
            ["line", { x1: "4", x2: "20", y1: "6", y2: "6" }],
            ["line", { x1: "4", x2: "14", y1: "12", y2: "12" }],
            ["line", { x1: "4", x2: "18", y1: "18", y2: "18" }],
        ],
    ],
    [
        "align-right",
        [
            ["line", { x1: "4", x2: "20", y1: "6", y2: "6" }],
            ["line", { x1: "10", x2: "20", y1: "12", y2: "12" }],
            ["line", { x1: "6", x2: "20", y1: "18", y2: "18" }],
        ],
    ],
    [
        "archive",
        [
            ["rect", { height: "5", rx: "1", width: "20", x: "2", y: "3" }],
            ["path", { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" }],
            ["line", { x1: "10", x2: "14", y1: "12", y2: "12" }],
        ],
    ],
    [
        "arrow-down",
        [
            ["line", { x1: "12", x2: "12", y1: "5", y2: "19" }],
            ["polyline", { points: "6 13 12 19 18 13" }],
        ],
    ],
    [
        "arrow-left",
        [
            ["line", { x1: "19", x2: "5", y1: "12", y2: "12" }],
            ["polyline", { points: "11 6 5 12 11 18" }],
        ],
    ],
    [
        "arrow-right",
        [
            ["line", { x1: "5", x2: "19", y1: "12", y2: "12" }],
            ["polyline", { points: "13 6 19 12 13 18" }],
        ],
    ],
    [
        "arrow-up",
        [
            ["line", { x1: "12", x2: "12", y1: "19", y2: "5" }],
            ["polyline", { points: "6 11 12 5 18 11" }],
        ],
    ],
    [
        "balance",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "12", x2: "12", y1: "4", y2: "20" }],
            ["line", { x1: "3", x2: "21", y1: "12", y2: "12" }],
        ],
    ],
    [
        "bookmark",
        [["path", { d: "M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17l-6-4-6 4z" }]],
    ],
    [
        "bookmark-plus",
        [
            ["path", { d: "M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17l-6-4-6 4z" }],
            ["line", { x1: "12", x2: "12", y1: "7", y2: "13" }],
            ["line", { x1: "9", x2: "15", y1: "10", y2: "10" }],
        ],
    ],
    [
        "camera",
        [
            [
                "path",
                {
                    d: "M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z",
                },
            ],
            ["circle", { cx: "12", cy: "13", r: "3.2" }],
        ],
    ],
    [
        "check",
        [["polyline", { points: "20 6 9 17 4 12" }]],
    ],
    [
        "chevron-down",
        [["polyline", { points: "6 9 12 15 18 9" }]],
    ],
    [
        "chevron-right",
        [["polyline", { points: "9 6 15 12 9 18" }]],
    ],
    [
        "chevron-up",
        [["polyline", { points: "6 15 12 9 18 15" }]],
    ],
    [
        "clock",
        [
            ["circle", { cx: "12", cy: "12", r: "9" }],
            ["polyline", { points: "12 7 12 12 15.5 14" }],
        ],
    ],
    [
        "close",
        [
            ["line", { x1: "6", x2: "18", y1: "6", y2: "18" }],
            ["line", { x1: "18", x2: "6", y1: "6", y2: "18" }],
        ],
    ],
    [
        "code",
        [
            ["polyline", { points: "8 7 3 12 8 17" }],
            ["polyline", { points: "16 7 21 12 16 17" }],
            ["line", { x1: "14", x2: "10", y1: "5", y2: "19" }],
        ],
    ],
    [
        "collapse-all",
        [
            ["polyline", { points: "7 15 12 20 17 15" }],
            ["polyline", { points: "7 9 12 4 17 9" }],
        ],
    ],
    [
        "columns",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "9", x2: "9", y1: "4", y2: "20" }],
            ["line", { x1: "15", x2: "15", y1: "4", y2: "20" }],
        ],
    ],
    [
        "copy",
        [
            ["rect", { height: "13", rx: "2", width: "13", x: "9", y: "9" }],
            ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
        ],
    ],
    [
        "cut",
        [
            ["circle", { cx: "6", cy: "6", r: "3" }],
            ["circle", { cx: "6", cy: "18", r: "3" }],
            ["line", { x1: "20", x2: "8.1", y1: "4", y2: "15.9" }],
            ["line", { x1: "14.5", x2: "20", y1: "14.5", y2: "20" }],
            ["line", { x1: "8.1", x2: "12", y1: "8.1", y2: "12" }],
        ],
    ],
    [
        "documents",
        [
            ["path", { d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" }],
            ["polyline", { points: "14 3 14 8 19 8" }],
            ["line", { x1: "9", x2: "15", y1: "13", y2: "13" }],
            ["line", { x1: "9", x2: "15", y1: "17", y2: "17" }],
        ],
    ],
    [
        "download",
        [
            ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
            ["polyline", { points: "7 10 12 15 17 10" }],
            ["line", { x1: "12", x2: "12", y1: "15", y2: "3" }],
        ],
    ],
    [
        "edit",
        [
            ["path", { d: "M12 20h9" }],
            ["path", { d: "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" }],
        ],
    ],
    [
        "external-link",
        [
            ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
            ["polyline", { points: "15 3 21 3 21 9" }],
            ["line", { x1: "10", x2: "21", y1: "14", y2: "3" }],
        ],
    ],
    [
        "eye",
        [
            ["path", { d: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" }],
            ["circle", { cx: "12", cy: "12", r: "3" }],
        ],
    ],
    [
        "eye-off",
        [
            ["path", { d: "M17.9 17.9A10.6 10.6 0 0 1 12 20c-6.5 0-10-8-10-8a18.2 18.2 0 0 1 5.1-5.9" }],
            ["path", { d: "M9.9 4.2A10.7 10.7 0 0 1 12 4c6.5 0 10 8 10 8a18.2 18.2 0 0 1-2.2 3.2" }],
            ["line", { x1: "3", x2: "21", y1: "3", y2: "21" }],
        ],
    ],
    [
        "file-plus",
        [
            ["path", { d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" }],
            ["polyline", { points: "14 3 14 8 19 8" }],
            ["line", { x1: "12", x2: "12", y1: "12", y2: "17" }],
            ["line", { x1: "9.5", x2: "14.5", y1: "14.5", y2: "14.5" }],
        ],
    ],
    [
        "file-text",
        [
            ["path", { d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" }],
            ["polyline", { points: "14 3 14 8 19 8" }],
            ["line", { x1: "9", x2: "15", y1: "13", y2: "13" }],
            ["line", { x1: "9", x2: "13", y1: "17", y2: "17" }],
        ],
    ],
    [
        "folder",
        [["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }]],
    ],
    [
        "folder-move",
        [
            ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
            ["line", { x1: "9", x2: "15", y1: "13", y2: "13" }],
            ["polyline", { points: "12 10 15 13 12 16" }],
        ],
    ],
    [
        "folder-open",
        [
            ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H7l-3 7V7z" }],
            ["path", { d: "M4 17l2.5-7H21l-2.5 7a2 2 0 0 1-1.9 1.5H5.5A1.5 1.5 0 0 1 4 17z" }],
        ],
    ],
    [
        "folder-plus",
        [
            ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
            ["line", { x1: "12", x2: "12", y1: "11", y2: "16" }],
            ["line", { x1: "9.5", x2: "14.5", y1: "13.5", y2: "13.5" }],
        ],
    ],
    [
        "gallery",
        [
            ["rect", { height: "8", rx: "1.5", width: "8", x: "3", y: "3" }],
            ["rect", { height: "8", rx: "1.5", width: "8", x: "13", y: "3" }],
            ["rect", { height: "8", rx: "1.5", width: "8", x: "3", y: "13" }],
            ["rect", { height: "8", rx: "1.5", width: "8", x: "13", y: "13" }],
            ["circle", { cx: "6", cy: "6", r: "0.9" }],
            ["polyline", { points: "4 10 6.5 7.5 10 10.5" }],
        ],
    ],
    [
        "graph",
        [
            ["circle", { cx: "6", cy: "6", r: "2.5" }],
            ["circle", { cx: "18", cy: "7", r: "2.5" }],
            ["circle", { cx: "12", cy: "18", r: "2.5" }],
            ["line", { x1: "8.4", x2: "15.5", y1: "6.2", y2: "6.8" }],
            ["line", { x1: "7.3", x2: "10.7", y1: "8.2", y2: "15.8" }],
            ["line", { x1: "16.7", x2: "13.3", y1: "9.2", y2: "15.8" }],
        ],
    ],
    [
        "grid",
        [
            ["rect", { height: "7", rx: "1", width: "7", x: "3", y: "3" }],
            ["rect", { height: "7", rx: "1", width: "7", x: "14", y: "3" }],
            ["rect", { height: "7", rx: "1", width: "7", x: "3", y: "14" }],
            ["rect", { height: "7", rx: "1", width: "7", x: "14", y: "14" }],
        ],
    ],
    [
        "grip",
        [
            ["circle", { cx: "9", cy: "7", r: "1" }],
            ["circle", { cx: "15", cy: "7", r: "1" }],
            ["circle", { cx: "9", cy: "12", r: "1" }],
            ["circle", { cx: "15", cy: "12", r: "1" }],
            ["circle", { cx: "9", cy: "17", r: "1" }],
            ["circle", { cx: "15", cy: "17", r: "1" }],
        ],
    ],
    [
        "hard-drive",
        [
            ["line", { x1: "22", x2: "2", y1: "12", y2: "12" }],
            ["path", { d: "M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z" }],
            ["circle", { cx: "6.5", cy: "16", r: "0.8" }],
            ["circle", { cx: "10", cy: "16", r: "0.8" }],
        ],
    ],
    [
        "help-circle",
        [
            ["circle", { cx: "12", cy: "12", r: "9" }],
            ["path", { d: "M9.4 9.2a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.3-2.6 3.7" }],
            ["circle", { cx: "12", cy: "17.2", r: "0.7" }],
        ],
    ],
    [
        "home",
        [
            ["path", { d: "M3 10.5 12 3l9 7.5" }],
            ["path", { d: "M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" }],
        ],
    ],
    [
        "image",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["circle", { cx: "8.5", cy: "9.5", r: "1.5" }],
            ["polyline", { points: "21 15 16 10 6 20" }],
        ],
    ],
    [
        "info",
        [
            ["circle", { cx: "12", cy: "12", r: "9" }],
            ["line", { x1: "12", x2: "12", y1: "11", y2: "16" }],
            ["circle", { cx: "12", cy: "8", r: "0.7" }],
        ],
    ],
    [
        "keyboard",
        [
            ["rect", { height: "12", rx: "2", width: "20", x: "2", y: "6" }],
            ["line", { x1: "6", x2: "6.01", y1: "10", y2: "10" }],
            ["line", { x1: "10", x2: "10.01", y1: "10", y2: "10" }],
            ["line", { x1: "14", x2: "14.01", y1: "10", y2: "10" }],
            ["line", { x1: "18", x2: "18.01", y1: "10", y2: "10" }],
            ["line", { x1: "7", x2: "17", y1: "14", y2: "14" }],
        ],
    ],
    [
        "link",
        [
            ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" }],
            ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }],
        ],
    ],
    [
        "links-in",
        [
            ["path", { d: "M10 20H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4" }],
            ["polyline", { points: "14 7 9 12 14 17" }],
            ["line", { x1: "20", x2: "9", y1: "12", y2: "12" }],
        ],
    ],
    [
        "links-out",
        [
            ["path", { d: "M10 20H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4" }],
            ["polyline", { points: "15 7 20 12 15 17" }],
            ["line", { x1: "9", x2: "20", y1: "12", y2: "12" }],
        ],
    ],
    [
        "list",
        [
            ["line", { x1: "8", x2: "21", y1: "6", y2: "6" }],
            ["line", { x1: "8", x2: "21", y1: "12", y2: "12" }],
            ["line", { x1: "8", x2: "21", y1: "18", y2: "18" }],
            ["circle", { cx: "4", cy: "6", r: "1" }],
            ["circle", { cx: "4", cy: "12", r: "1" }],
            ["circle", { cx: "4", cy: "18", r: "1" }],
        ],
    ],
    [
        "logs",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "7", x2: "17", y1: "8", y2: "8" }],
            ["polyline", { points: "7 11 10 13.5 7 16" }],
            ["line", { x1: "12", x2: "17", y1: "16", y2: "16" }],
        ],
    ],
    [
        "maximize",
        [
            ["polyline", { points: "15 3 21 3 21 9" }],
            ["polyline", { points: "9 21 3 21 3 15" }],
            ["line", { x1: "21", x2: "14", y1: "3", y2: "10" }],
            ["line", { x1: "3", x2: "10", y1: "21", y2: "14" }],
        ],
    ],
    [
        "monitor",
        [
            ["rect", { height: "12", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "8", x2: "16", y1: "20", y2: "20" }],
            ["line", { x1: "12", x2: "12", y1: "16", y2: "20" }],
        ],
    ],
    [
        "moon",
        [["path", { d: "M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z" }]],
    ],
    [
        "more-vertical",
        [
            ["circle", { cx: "12", cy: "5", r: "1.2" }],
            ["circle", { cx: "12", cy: "12", r: "1.2" }],
            ["circle", { cx: "12", cy: "19", r: "1.2" }],
        ],
    ],
    [
        "music",
        [
            ["path", { d: "M9 18V5l12-2v13" }],
            ["circle", { cx: "6", cy: "18", r: "3" }],
            ["circle", { cx: "18", cy: "16", r: "3" }],
        ],
    ],
    [
        "outline",
        [
            ["line", { x1: "8", x2: "20", y1: "6", y2: "6" }],
            ["line", { x1: "8", x2: "20", y1: "12", y2: "12" }],
            ["line", { x1: "8", x2: "20", y1: "18", y2: "18" }],
            ["circle", { cx: "4.5", cy: "6", r: "1" }],
            ["circle", { cx: "4.5", cy: "12", r: "1" }],
            ["circle", { cx: "4.5", cy: "18", r: "1" }],
        ],
    ],
    [
        "panel-bottom",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "3", x2: "21", y1: "15", y2: "15" }],
        ],
    ],
    [
        "panel-left",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "9", x2: "9", y1: "4", y2: "20" }],
        ],
    ],
    [
        "panel-right",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "15", x2: "15", y1: "4", y2: "20" }],
        ],
    ],
    [
        "paste",
        [
            ["rect", { height: "16", rx: "2", width: "14", x: "5", y: "5" }],
            ["path", { d: "M9 5V3h6v2" }],
        ],
    ],
    [
        "path",
        [
            ["circle", { cx: "6", cy: "19", r: "3" }],
            ["path", { d: "M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" }],
            ["circle", { cx: "18", cy: "5", r: "3" }],
        ],
    ],
    [
        "pause",
        [
            ["rect", { height: "14", rx: "1", width: "4", x: "6", y: "5" }],
            ["rect", { height: "14", rx: "1", width: "4", x: "14", y: "5" }],
        ],
    ],
    [
        "pin",
        [
            ["path", { d: "M12 17v5" }],
            ["path", { d: "M9 4h6l1 6 3 3H5l3-3 1-6z" }],
        ],
    ],
    [
        "play",
        [["polygon", { points: "6 4 20 12 6 20 6 4" }]],
    ],
    [
        "plug",
        [
            ["path", { d: "M8 7h8v5a4 4 0 0 1-8 0V7z" }],
            ["path", { d: "M12 16v5" }],
            ["path", { d: "M9 3v4" }],
            ["path", { d: "M15 3v4" }],
        ],
    ],
    [
        "plus",
        [
            ["line", { x1: "12", x2: "12", y1: "5", y2: "19" }],
            ["line", { x1: "5", x2: "19", y1: "12", y2: "12" }],
        ],
    ],
    [
        "redo",
        [
            ["polyline", { points: "15 14 20 9 15 4" }],
            ["path", { d: "M4 20v-4a7 7 0 0 1 7-7h9" }],
        ],
    ],
    [
        "refresh",
        [
            ["polyline", { points: "23 4 23 10 17 10" }],
            ["polyline", { points: "1 20 1 14 7 14" }],
            ["path", { d: "M3.5 9a9 9 0 0 1 14.8-3.4L23 10" }],
            ["path", { d: "M20.5 15a9 9 0 0 1-14.8 3.4L1 14" }],
        ],
    ],
    [
        "restore",
        [
            ["polyline", { points: "4 14 10 14 10 20" }],
            ["polyline", { points: "20 10 14 10 14 4" }],
            ["line", { x1: "14", x2: "21", y1: "10", y2: "3" }],
            ["line", { x1: "3", x2: "10", y1: "21", y2: "14" }],
        ],
    ],
    [
        "search",
        [
            ["circle", { cx: "11", cy: "11", r: "7" }],
            ["line", { x1: "20", x2: "16.2", y1: "20", y2: "16.2" }],
        ],
    ],
    [
        "search-text",
        [
            ["line", { x1: "4", x2: "20", y1: "7", y2: "7" }],
            ["line", { x1: "4", x2: "14", y1: "12", y2: "12" }],
            ["line", { x1: "4", x2: "11", y1: "17", y2: "17" }],
            ["circle", { cx: "17.5", cy: "15.5", r: "2.5" }],
            ["line", { x1: "19.5", x2: "21", y1: "17.5", y2: "19" }],
        ],
    ],
    [
        "settings",
        [
            ["circle", { cx: "12", cy: "12", r: "3" }],
            [
                "path",
                {
                    d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
                },
            ],
        ],
    ],
    [
        "skip-back",
        [
            ["polygon", { points: "19 20 9 12 19 4 19 20" }],
            ["line", { x1: "5", x2: "5", y1: "5", y2: "19" }],
        ],
    ],
    [
        "skip-forward",
        [
            ["polygon", { points: "5 4 15 12 5 20 5 4" }],
            ["line", { x1: "19", x2: "19", y1: "5", y2: "19" }],
        ],
    ],
    [
        "smartphone",
        [
            ["rect", { height: "18", rx: "2", width: "12", x: "6", y: "3" }],
            ["line", { x1: "12", x2: "12.01", y1: "17", y2: "17" }],
        ],
    ],
    [
        "sort",
        [
            ["polyline", { points: "7 15 10 18 13 15" }],
            ["line", { x1: "10", x2: "10", y1: "6", y2: "18" }],
            ["polyline", { points: "17 9 14 6 11 9" }],
            ["line", { x1: "14", x2: "14", y1: "6", y2: "18" }],
        ],
    ],
    [
        "split-column",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "3", x2: "21", y1: "12", y2: "12" }],
        ],
    ],
    [
        "split-row",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "12", x2: "12", y1: "4", y2: "20" }],
        ],
    ],
    [
        "split-vertical",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "12", x2: "12", y1: "4", y2: "20" }],
        ],
    ],
    [
        "stop",
        [["rect", { height: "12", rx: "1.5", width: "12", x: "6", y: "6" }]],
    ],
    [
        "sun",
        [
            ["circle", { cx: "12", cy: "12", r: "4" }],
            ["line", { x1: "12", x2: "12", y1: "2", y2: "4" }],
            ["line", { x1: "12", x2: "12", y1: "20", y2: "22" }],
            ["line", { x1: "4.9", x2: "6.3", y1: "4.9", y2: "6.3" }],
            ["line", { x1: "17.7", x2: "19.1", y1: "17.7", y2: "19.1" }],
            ["line", { x1: "2", x2: "4", y1: "12", y2: "12" }],
            ["line", { x1: "20", x2: "22", y1: "12", y2: "12" }],
            ["line", { x1: "4.9", x2: "6.3", y1: "19.1", y2: "17.7" }],
            ["line", { x1: "17.7", x2: "19.1", y1: "6.3", y2: "4.9" }],
        ],
    ],
    [
        "swap",
        [
            ["polyline", { points: "17 2 21 6 17 10" }],
            ["line", { x1: "3", x2: "21", y1: "6", y2: "6" }],
            ["polyline", { points: "7 22 3 18 7 14" }],
            ["line", { x1: "21", x2: "3", y1: "18", y2: "18" }],
        ],
    ],
    [
        "table",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "3", x2: "21", y1: "10", y2: "10" }],
            ["line", { x1: "3", x2: "21", y1: "15", y2: "15" }],
            ["line", { x1: "9", x2: "9", y1: "10", y2: "20" }],
            ["line", { x1: "15", x2: "15", y1: "10", y2: "20" }],
        ],
    ],
    [
        "tablet",
        [
            ["rect", { height: "18", rx: "2", width: "16", x: "4", y: "3" }],
            ["line", { x1: "12", x2: "12.01", y1: "17", y2: "17" }],
        ],
    ],
    [
        "tag",
        [
            ["path", { d: "M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V4h9l8.6 8.6a2 2 0 0 1 0 .8z" }],
            ["circle", { cx: "7.5", cy: "8.5", r: "1.2" }],
        ],
    ],
    [
        "template",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["line", { x1: "3", x2: "21", y1: "10", y2: "10" }],
            ["line", { x1: "10", x2: "10", y1: "10", y2: "20" }],
        ],
    ],
    [
        "terminal",
        [
            ["polyline", { points: "4 17 10 11 4 5" }],
            ["line", { x1: "12", x2: "20", y1: "19", y2: "19" }],
        ],
    ],
    [
        "trash",
        [
            ["polyline", { points: "3 6 5 6 21 6" }],
            ["path", { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" }],
            ["path", { d: "M10 11v6" }],
            ["path", { d: "M14 11v6" }],
            ["path", { d: "M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" }],
        ],
    ],
    [
        "undo",
        [
            ["polyline", { points: "9 14 4 9 9 4" }],
            ["path", { d: "M20 20v-4a7 7 0 0 0-7-7H4" }],
        ],
    ],
    [
        "vault",
        [
            ["rect", { height: "16", rx: "2", width: "18", x: "3", y: "4" }],
            ["circle", { cx: "12", cy: "12", r: "3" }],
            ["line", { x1: "12", x2: "12", y1: "7", y2: "9" }],
            ["line", { x1: "12", x2: "12", y1: "15", y2: "17" }],
            ["line", { x1: "7", x2: "9", y1: "12", y2: "12" }],
            ["line", { x1: "15", x2: "17", y1: "12", y2: "12" }],
        ],
    ],
    [
        "vault-manage",
        [
            ["rect", { height: "16", rx: "2", width: "15", x: "5", y: "4" }],
            ["line", { x1: "9", x2: "9", y1: "4", y2: "20" }],
            ["circle", { cx: "14.5", cy: "12", r: "2" }],
            ["line", { x1: "14.5", x2: "14.5", y1: "14", y2: "16" }],
            ["line", { x1: "3", x2: "5", y1: "8", y2: "8" }],
            ["line", { x1: "3", x2: "5", y1: "16", y2: "16" }],
        ],
    ],
    [
        "video",
        [
            ["rect", { height: "12", rx: "2", width: "14", x: "2", y: "6" }],
            ["polygon", { points: "22 7 16 11 16 13 22 17 22 7" }],
        ],
    ],
    [
        "window-close",
        [
            ["line", { x1: "6", x2: "18", y1: "6", y2: "18" }],
            ["line", { x1: "18", x2: "6", y1: "6", y2: "18" }],
        ],
    ],
    [
        "window-maximize",
        [["rect", { height: "12", rx: "1", width: "12", x: "6", y: "6" }]],
    ],
    [
        "window-minimize",
        [["line", { x1: "5", x2: "19", y1: "12", y2: "12" }]],
    ],
    [
        "window-restore",
        [
            ["rect", { height: "10", rx: "1", width: "10", x: "5", y: "9" }],
            ["path", { d: "M9 9V6a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-3" }],
        ],
    ],
    [
        "workspace",
        [
            ["polygon", { points: "12 3 3 7.5 12 12 21 7.5 12 3" }],
            ["polyline", { points: "3 12 12 16.5 21 12" }],
            ["polyline", { points: "3 16.5 12 21 21 16.5" }],
        ],
    ],
]);

/**
 * Builds an inline SVG icon element using safe DOM element APIs, cloning from a per-document
 * cached template when `cloneNode` is available.
 * @param {Document} documentObject DOM document factory.
 * @param {string} iconName Canonical icon identifier.
 * @param {string} [extraClass] Optional extra CSS class name.
 * @returns {SVGElement}
 */
export function createShellIcon(documentObject, iconName, extraClass = "") {
    const resolvedName = ICON_DEFINITIONS.has(iconName) ? iconName : "plug";
    const className = extraClass ? `ui-icon ${extraClass}` : "ui-icon";

    if (documentObject !== null && typeof documentObject === "object") {
        let documentCache = ICON_TEMPLATE_CACHE.get(documentObject);
        if (!documentCache) {
            documentCache = new Map();
            ICON_TEMPLATE_CACHE.set(documentObject, documentCache);
        }
        let template = documentCache.get(resolvedName);
        if (!template) {
            template = buildIconSvgElement(documentObject, resolvedName, "");
            documentCache.set(resolvedName, template);
        }
        if (typeof template.cloneNode === "function") {
            const cloned = /** @type {SVGElement} */ (template.cloneNode(true));
            cloned.setAttribute("class", className);
            return cloned;
        }
    }

    return buildIconSvgElement(documentObject, resolvedName, className);
}

/**
 * Constructs one inline SVG element for `resolvedName` without template cloning.
 * @param {Document} documentObject DOM document factory.
 * @param {string} resolvedName Validated icon key from `ICON_DEFINITIONS`.
 * @param {string} className Target CSS class attribute string.
 * @returns {SVGElement}
 */
function buildIconSvgElement(documentObject, resolvedName, className) {
    const createSvgNode =
        typeof documentObject.createElementNS === "function"
            ? (tag) => documentObject.createElementNS(SVG_NAMESPACE, tag)
            : (tag) => documentObject.createElement(tag);

    const svg = createSvgNode("svg");
    if (className.length > 0) {
        svg.setAttribute("class", className);
    }
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");

    const shapes = ICON_DEFINITIONS.get(resolvedName) ?? [];
    for (const [tag, attributes] of shapes) {
        const element = createSvgNode(tag);
        for (const [key, value] of Object.entries(attributes)) {
            element.setAttribute(key, value);
        }
        svg.appendChild(element);
    }
    return svg;
}
