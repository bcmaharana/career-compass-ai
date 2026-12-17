export type DiagramShapeKind = "rectangle" | "ellipse" | "circle" | "triangle" | "diamond" | "pentagon" | "hexagon";

export const DIAGRAM_ICON_NAMES = [
  "award", "badge-check", "book-open", "briefcase", "building-2", "calendar-days", "check",
  "circle-help", "clock-3", "code-2", "compass", "file-text", "flag", "globe-2",
  "graduation-cap", "heart", "home", "layers", "lightbulb", "link", "map-pin", "megaphone",
  "message-circle", "network", "rocket", "search", "shield-check", "star", "target",
  "trending-up", "trophy", "user-round", "users-round", "wrench", "zap",
] as const;

export type DiagramIconName = (typeof DIAGRAM_ICON_NAMES)[number];

export interface DiagramShape {
  id: string;
  group_id?: string | null;
  kind: DiagramShapeKind | "icon";
  icon_name?: DiagramIconName | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  text: string;
  text_html?: string | null;
  font_size: number;
  font_family?: string;
  text_color: string;
  bold: boolean;
  italic: boolean;
  text_align: "left" | "center" | "right";
  text_vertical_align: "top" | "middle" | "bottom";
  fill: string;
  stroke: string;
  stroke_width: number;
}

export interface DiagramConnector {
  id: string;
  source_id: string;
  target_id: string;
  color: string;
  stroke_width: number;
  arrow: boolean;
  label: string;
}

export interface DiagramLine {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  stroke_width: number;
  arrow_start: boolean;
  arrow_end: boolean;
  start_shape_id?: string | null;
  start_anchor_x?: number | null;
  start_anchor_y?: number | null;
  end_shape_id?: string | null;
  end_anchor_x?: number | null;
  end_anchor_y?: number | null;
}

export interface DiagramDocument {
  version: 1;
  shapes: DiagramShape[];
  connectors: DiagramConnector[];
  lines: DiagramLine[];
}

export type DiagramDocumentInput = {
  version: 1;
  shapes?: DiagramShape[];
  connectors?: DiagramConnector[];
  lines?: DiagramLine[];
};

export const EMPTY_DIAGRAM: DiagramDocument = { version: 1, shapes: [], connectors: [], lines: [] };
