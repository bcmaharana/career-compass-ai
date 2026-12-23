export type DiagramShapeKind = "rectangle" | "ellipse" | "circle" | "triangle" | "diamond" | "pentagon" | "hexagon";

export const DIAGRAM_ICON_NAMES = [
  "activity", "award", "badge-check", "bar-chart-3", "book-open", "brain", "briefcase",
  "building-2", "calendar-days", "check", "chart-pie", "circle-dollar-sign", "circle-help",
  "clipboard-check", "clock-3", "cloud", "code-2", "compass", "cpu", "database", "factory",
  "file-check-2", "file-text", "flag", "flask-conical", "gauge", "git-branch", "globe-2",
  "graduation-cap", "handshake", "heart", "home", "info", "layers", "layers-2", "leaf",
  "lightbulb", "link", "lock-keyhole", "map-pin", "megaphone", "message-circle", "microscope",
  "network", "package-check", "puzzle", "rocket", "scale", "search", "server", "shield-check",
  "sparkles", "star", "target", "timer", "trending-up", "trophy", "user-round", "users-round",
  "workflow", "wrench", "zap",
] as const;

export type DiagramIconName = (typeof DIAGRAM_ICON_NAMES)[number];

export interface DiagramShape {
  id: string;
  group_id?: string | null;
  kind: DiagramShapeKind | "icon" | "image";
  icon_name?: DiagramIconName | null;
  image_url?: string | null;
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

export type DiagramLineRoute = "straight" | "curve" | "orthogonal";

export interface DiagramPoint {
  x: number;
  y: number;
}

export interface DiagramLine {
  id: string;
  route: DiagramLineRoute;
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
  /** Orthogonal route waypoints, or the two cubic control points for a curve. */
  waypoints?: DiagramPoint[] | null;
}

export type DiagramLineInput = Omit<DiagramLine, "route"> & { route?: DiagramLineRoute };

export interface DiagramDocument {
  version: 1;
  background_color: string;
  shapes: DiagramShape[];
  connectors: DiagramConnector[];
  lines: DiagramLine[];
}

export type DiagramDocumentInput = {
  version: 1;
  background_color?: string | null;
  shapes?: DiagramShape[];
  connectors?: DiagramConnector[];
  lines?: DiagramLineInput[];
};

export const EMPTY_DIAGRAM: DiagramDocument = { version: 1, background_color: "#ffffff", shapes: [], connectors: [], lines: [] };
