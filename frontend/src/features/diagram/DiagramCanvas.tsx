import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Arrow, Circle, Ellipse, Group, Layer, Line, Rect, Shape, Stage, Text, Transformer } from "react-konva";
import { createPortal } from "react-dom";
import type Konva from "konva";
import {
  Activity, Award, BadgeCheck, BarChart3, BookOpen, Brain, Briefcase, Building2, CalendarDays,
  ChartPie, Check, CircleDollarSign, CircleHelp, ClipboardCheck, Clock3, Cloud, Code2, Compass,
  Cpu, Database, Factory, FileCheck2, FileText, Flag, FlaskConical, Gauge, GitBranch, Globe2,
  GraduationCap, Handshake, Heart, Home, Info, Layers, Layers2, Leaf, Lightbulb, Link,
  LockKeyhole, MapPin, Megaphone, MessageCircle, Microscope, Network, PackageCheck, Puzzle, Rocket,
  Scale, Search, Server, ShieldCheck, Sparkles, Star, Target, Timer, TrendingUp, Trophy, UserRound,
  UsersRound, Workflow, Wrench, Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { RichTextEditor, RICH_TEXT_CONTENT_CLASSES } from "@bcmaharana/ui-kit";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { linkifyPlainUrls } from "@/lib/linkify-plain-urls";
import { DIAGRAM_ICON_NAMES, EMPTY_DIAGRAM } from "./diagram-types";
import type { DiagramConnector, DiagramDocument, DiagramDocumentInput, DiagramIconName, DiagramLine, DiagramLineRoute, DiagramPoint, DiagramShape, DiagramShapeKind } from "./diagram-types";

const CANVAS_WIDTH = 1600;
const MAX_CANVAS_HEIGHT = 10000;
const MAX_SHAPE_TEXT_HTML_LENGTH = 4000;
const LINE_STUB_LENGTH = 24;
type LineTool = DiagramLineRoute | "start-arrow" | "end-arrow" | "both-arrows";
type InfographicTemplate = "process" | "timeline" | "comparison" | "stats" | "swot" | "funnel" | "cycle" | "org-chart";
type SelectedItem = { kind: "shape" | "connector" | "line"; id: string } | null;
type EndpointSnap = { x: number; y: number; shapeId: string; anchorX: number; anchorY: number; distance: number };
type LinePreview = Pick<DiagramLine, "route" | "x1" | "y1" | "x2" | "y2" | "start_shape_id" | "start_anchor_x" | "start_anchor_y" | "end_shape_id" | "end_anchor_x" | "end_anchor_y">;

const ICON_COMPONENTS: Record<DiagramIconName, LucideIcon> = {
  activity: Activity, award: Award, "badge-check": BadgeCheck, "bar-chart-3": BarChart3,
  "book-open": BookOpen, brain: Brain, briefcase: Briefcase, "building-2": Building2,
  "calendar-days": CalendarDays, check: Check, "chart-pie": ChartPie,
  "circle-dollar-sign": CircleDollarSign, "circle-help": CircleHelp, "clipboard-check": ClipboardCheck,
  "clock-3": Clock3, cloud: Cloud, "code-2": Code2, compass: Compass, cpu: Cpu, database: Database,
  factory: Factory, "file-check-2": FileCheck2, "file-text": FileText, flag: Flag,
  "flask-conical": FlaskConical, gauge: Gauge, "git-branch": GitBranch, "globe-2": Globe2,
  "graduation-cap": GraduationCap, handshake: Handshake, heart: Heart, home: Home, info: Info,
  layers: Layers, "layers-2": Layers2, leaf: Leaf, lightbulb: Lightbulb, link: Link,
  "lock-keyhole": LockKeyhole, "map-pin": MapPin, megaphone: Megaphone,
  "message-circle": MessageCircle, microscope: Microscope, network: Network,
  "package-check": PackageCheck, puzzle: Puzzle, rocket: Rocket, scale: Scale, search: Search,
  server: Server, "shield-check": ShieldCheck, sparkles: Sparkles, star: Star, target: Target,
  timer: Timer, "trending-up": TrendingUp, trophy: Trophy, "user-round": UserRound,
  "users-round": UsersRound, workflow: Workflow, wrench: Wrench, zap: Zap,
};

function iconLabel(name: DiagramIconName): string {
  return name.split("-").map((part) => part === "2" || part === "3" ? part : `${part[0]!.toUpperCase()}${part.slice(1)}`).join(" ");
}

function copyDocument(document: DiagramDocument): DiagramDocument {
  return structuredClone(document);
}

function shapeEditorValue(shape: DiagramShape): string {
  if (shape.text_html) return shape.text_html;
  const escaped = shape.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return escaped.split("\n").map((line) => `<div>${line || "<br>"}</div>`).join("");
}

function sanitizeShapeHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const allowedTags = new Set(["b", "strong", "i", "em", "u", "strike", "span", "div", "p", "br", "ul", "ol", "li", "blockquote", "a"]);
  const allowedStyles = new Set(["color", "margin", "background-color", "font-family", "font-size", "text-align", "list-style-type", "-webkit-text-fill-color"]);
  const blockedTags = new Set(["script", "style", "iframe", "object", "svg", "math"]);
  function cleanChildren(source: ParentNode): string {
    return Array.from(source.childNodes).map((node) => {
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      if (!(node instanceof HTMLElement)) return "";
      const tag = node.tagName.toLowerCase();
      if (blockedTags.has(tag)) return "";
      const children = cleanChildren(node);
      if (!allowedTags.has(tag)) return children;
      const safe = document.createElement(tag);
      for (const property of allowedStyles) {
        const value = node.style.getPropertyValue(property);
        if (value) safe.style.setProperty(property, value);
      }
      if (tag === "span" && (node.dataset.rainbow === "true" || ["sunset", "ocean"].includes(node.dataset.gradient ?? ""))) {
        if (node.dataset.rainbow === "true") safe.dataset.rainbow = "true";
        if (node.dataset.gradient) safe.dataset.gradient = node.dataset.gradient;
      }
      if (tag === "a") {
        const href = node.getAttribute("href") ?? "";
        if (/^(https?:|mailto:)/i.test(href)) {
          safe.setAttribute("href", href);
          safe.setAttribute("target", "_blank");
          safe.setAttribute("rel", "noreferrer noopener");
        }
      }
      safe.innerHTML = children;
      return safe.outerHTML;
    }).join("");
  }
  return cleanChildren(parsed.body);
}

function scaleShapeHtmlFontSizes(html: string, scale: number): string {
  if (Math.abs(scale - 1) < 0.001) return html;
  const parsed = new DOMParser().parseFromString(html, "text/html");
  for (const element of Array.from(parsed.body.querySelectorAll<HTMLElement>("[style]"))) {
    const fontSize = element.style.fontSize;
    const match = fontSize.match(/^([\d.]+)(px|pt)$/i);
    if (!match) continue;
    const pixels = Number(match[1]) * (match[2]!.toLowerCase() === "pt" ? 4 / 3 : 1) * scale;
    element.style.fontSize = `${Math.max(0.5, pixels)}px`;
  }
  return parsed.body.innerHTML;
}

function shapeOutline(shape: DiagramShape): [number, number][] {
  if (shape.kind === "rectangle" || shape.kind === "icon" || shape.kind === "image") return [[0, 0], [shape.width, 0], [shape.width, shape.height], [0, shape.height]];
  if (shape.kind === "ellipse" || shape.kind === "circle") {
    return Array.from({ length: 64 }, (_, index) => {
      const angle = (index * 2 * Math.PI) / 64;
      return [shape.width / 2 + Math.cos(angle) * shape.width / 2, shape.height / 2 + Math.sin(angle) * shape.height / 2];
    });
  }
  const sides = shape.kind === "triangle" ? 3 : shape.kind === "diamond" ? 4 : shape.kind === "pentagon" ? 5 : 6;
  return Array.from({ length: sides }, (_, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / sides;
    const radiusX = shape.kind === "diamond" ? shape.width / 2 : shape.width / 2 - 2;
    const radiusY = shape.kind === "diamond" ? shape.height / 2 : shape.height / 2 - 2;
    return [shape.width / 2 + Math.cos(angle) * radiusX, shape.height / 2 + Math.sin(angle) * radiusY];
  });
}

function shapeLocalToWorld(shape: DiagramShape, point: [number, number]): [number, number] {
  const [rx, ry] = rotatePoint(point[0] - shape.width / 2, point[1] - shape.height / 2, shape.rotation);
  return [shape.x + shape.width / 2 + rx, shape.y + shape.height / 2 + ry];
}

function shapeBounds(shape: DiagramShape) {
  const points = shapeOutline(shape).map((point) => shapeLocalToWorld(shape, point));
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

function pointOnShapeAnchor(shape: DiagramShape, anchorX: number, anchorY: number): [number, number] {
  return shapeLocalToWorld(shape, [
    shape.width / 2 + anchorX * shape.width / 2,
    shape.height / 2 + anchorY * shape.height / 2,
  ]);
}

function shapeSnapPoints(shape: DiagramShape): [number, number][] {
  if (shape.kind === "circle" || shape.kind === "ellipse") {
    return [
      [shape.width / 2, 0],
      [shape.width, shape.height / 2],
      [shape.width / 2, shape.height],
      [0, shape.height / 2],
    ];
  }
  const outline = shapeOutline(shape);
  return outline.map((point, index) => {
    const next = outline[(index + 1) % outline.length]!;
    return [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2];
  });
}

function closestShapeAnchor(shape: DiagramShape, x: number, y: number): EndpointSnap {
  let nearest: EndpointSnap | null = null;
  for (const point of shapeSnapPoints(shape)) {
    const [worldX, worldY] = shapeLocalToWorld(shape, point);
    const distance = Math.hypot(x - worldX, y - worldY);
    if (!nearest || distance < nearest.distance) {
      nearest = {
        x: worldX,
        y: worldY,
        shapeId: shape.id,
        anchorX: Math.max(-1, Math.min(1, (point[0] - shape.width / 2) / (shape.width / 2))),
        anchorY: Math.max(-1, Math.min(1, (point[1] - shape.height / 2) / (shape.height / 2))),
        distance,
      };
    }
  }
  return nearest!;
}

function syncAttachedLines(lines: DiagramLine[], shape: DiagramShape): DiagramLine[] {
  return lines.map((line) => {
    let next = line;
    if (line.start_shape_id === shape.id && line.start_anchor_x != null && line.start_anchor_y != null) {
      const [x1, y1] = pointOnShapeAnchor(shape, line.start_anchor_x, line.start_anchor_y);
      next = { ...next, x1, y1 };
    }
    if (line.end_shape_id === shape.id && line.end_anchor_x != null && line.end_anchor_y != null) {
      const [x2, y2] = pointOnShapeAnchor(shape, line.end_anchor_x, line.end_anchor_y);
      next = { ...next, x2, y2 };
    }
    return next;
  });
}

function normalizeDocument(document: DiagramDocumentInput): DiagramDocument {
  return {
    version: 1,
    background_color: document.background_color ?? "#ffffff",
    shapes: structuredClone(document.shapes ?? []).map((shape) => ({
      ...shape,
      font_size: shape.font_size ?? 16,
      font_family: shape.font_family ?? "Arial, Helvetica, sans-serif",
      text_color: shape.text_color ?? "#0f172a",
      bold: shape.bold ?? false,
      italic: shape.italic ?? false,
      text_align: shape.text_align ?? "center",
      text_vertical_align: shape.text_vertical_align ?? "middle",
    })),
    connectors: structuredClone(document.connectors ?? []),
    lines: structuredClone(document.lines ?? []).map((line) => ({
      ...line,
      route: line.route ?? "orthogonal",
    })),
  };
}

function canvasHeight(document: DiagramDocument, routedLines = routeLinePaths(document.lines, document.shapes)): number {
  const shapeBottom = Math.max(0, ...document.shapes.map((shape) => shape.y + shape.height));
  const lineBottom = Math.max(
    0,
    ...Array.from(routedLines.values(), (points) => {
      return Math.max(...points.filter((_, index) => index % 2 === 1));
    }),
  );
  const bottom = Math.max(shapeBottom, lineBottom);
  return bottom === 0 ? 0 : Math.min(MAX_CANVAS_HEIGHT, Math.ceil(bottom + 20));
}

type LinePoint = { x: number; y: number };
type LinePort = { axis: "horizontal" | "vertical"; direction: number };
type RoutedLine = Pick<
  DiagramLine,
  | "route"
  | "x1"
  | "y1"
  | "x2"
  | "y2"
  | "start_shape_id"
  | "start_anchor_x"
  | "start_anchor_y"
  | "end_shape_id"
  | "end_anchor_x"
  | "end_anchor_y"
  | "waypoints"
>;

function shapeAnchorNormal(shape: DiagramShape, anchorX: number, anchorY: number): LinePoint {
  const localPoint: LinePoint = {
    x: shape.width / 2 + anchorX * shape.width / 2,
    y: shape.height / 2 + anchorY * shape.height / 2,
  };
  let normal: LinePoint;

  if (shape.kind === "circle" || shape.kind === "ellipse") {
    normal = {
      x: anchorX / Math.max(shape.width / 2, 0.001),
      y: anchorY / Math.max(shape.height / 2, 0.001),
    };
  } else {
    const outline = shapeOutline(shape);
    let nearestDistance = Number.POSITIVE_INFINITY;
    normal = { x: anchorX, y: anchorY };
    for (let index = 0; index < outline.length; index++) {
      const start = outline[index]!;
      const end = outline[(index + 1) % outline.length]!;
      const dx = end[0] - start[0];
      const dy = end[1] - start[1];
      const lengthSquared = dx * dx + dy * dy || 1;
      const offset = Math.max(0, Math.min(1, ((localPoint.x - start[0]) * dx + (localPoint.y - start[1]) * dy) / lengthSquared));
      const closestX = start[0] + offset * dx;
      const closestY = start[1] + offset * dy;
      const distance = (localPoint.x - closestX) ** 2 + (localPoint.y - closestY) ** 2;
      if (distance >= nearestDistance) continue;
      nearestDistance = distance;
      const midpointX = (start[0] + end[0]) / 2 - shape.width / 2;
      const midpointY = (start[1] + end[1]) / 2 - shape.height / 2;
      const pointsOutward = dy * midpointX - dx * midpointY >= 0;
      normal = pointsOutward ? { x: dy, y: -dx } : { x: -dy, y: dx };
    }
  }

  const magnitude = Math.hypot(normal.x, normal.y) || 1;
  const [worldX, worldY] = rotatePoint(normal.x / magnitude, normal.y / magnitude, shape.rotation);
  return { x: worldX, y: worldY };
}

function linePort(line: RoutedLine, endpoint: "start" | "end"): LinePort | null {
  const shapeId = endpoint === "start" ? line.start_shape_id : line.end_shape_id;
  const anchorX = endpoint === "start" ? line.start_anchor_x : line.end_anchor_x;
  const anchorY = endpoint === "start" ? line.start_anchor_y : line.end_anchor_y;
  if (!shapeId || anchorX == null || anchorY == null) return null;
  if (Math.abs(anchorX) >= Math.abs(anchorY)) {
    return { axis: "horizontal", direction: Math.sign(anchorX) || 1 };
  }
  return { axis: "vertical", direction: Math.sign(anchorY) || 1 };
}

function curveControlPoints(line: RoutedLine, shapes: DiagramShape[] = []): [LinePoint, LinePoint] {
  if (line.waypoints && line.waypoints.length >= 2) {
    return [
      { x: line.waypoints[0]!.x, y: line.waypoints[0]!.y },
      { x: line.waypoints[1]!.x, y: line.waypoints[1]!.y },
    ];
  }

  const dx = line.x2 - line.x1;
  const dy = line.y2 - line.y1;
  const length = Math.hypot(dx, dy) || 1;
  const startShape = shapes.find((shape) => shape.id === line.start_shape_id);
  const endShape = shapes.find((shape) => shape.id === line.end_shape_id);
  const startNormal = startShape && line.start_anchor_x != null && line.start_anchor_y != null
    ? shapeAnchorNormal(startShape, line.start_anchor_x, line.start_anchor_y)
    : null;
  const endNormal = endShape && line.end_anchor_x != null && line.end_anchor_y != null
    ? shapeAnchorNormal(endShape, line.end_anchor_x, line.end_anchor_y)
    : null;
  const handleLength = Math.min(80, length * 0.2);

  if (!startNormal && !endNormal) {
    const bend = Math.min(80, length * 0.2);
    const control = {
      x: (line.x1 + line.x2) / 2 - (dy / length) * bend * 2,
      y: (line.y1 + line.y2) / 2 + (dx / length) * bend * 2,
    };
    return [
      {
        x: line.x1 + (control.x - line.x1) * (2 / 3),
        y: line.y1 + (control.y - line.y1) * (2 / 3),
      },
      {
        x: line.x2 + (control.x - line.x2) * (2 / 3),
        y: line.y2 + (control.y - line.y2) * (2 / 3),
      },
    ];
  }

  let startControl = startNormal
    ? { x: line.x1 + startNormal.x * handleLength, y: line.y1 + startNormal.y * handleLength }
    : { x: line.x1 + (dx / length) * handleLength, y: line.y1 + (dy / length) * handleLength };
  let endControl = endNormal
    ? { x: line.x2 + endNormal.x * handleLength, y: line.y2 + endNormal.y * handleLength }
    : { x: line.x2 - (dx / length) * handleLength, y: line.y2 - (dy / length) * handleLength };

  if (startNormal && endNormal && startShape) {
    const alignment = startNormal.x * endNormal.x + startNormal.y * endNormal.y;
    const tangent = {
      x: startNormal.x - endNormal.x * alignment,
      y: startNormal.y - endNormal.y * alignment,
    };
    const tangentLength = Math.hypot(tangent.x, tangent.y);
    if (tangentLength > 0.001) {
      const unitTangent = { x: tangent.x / tangentLength, y: tangent.y / tangentLength };
      const bounds = shapeBounds(startShape);
      const corners = [
        { x: bounds.x, y: bounds.y },
        { x: bounds.x + bounds.width, y: bounds.y },
        { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
        { x: bounds.x, y: bounds.y + bounds.height },
      ];
      const clearance = Math.max(...corners.map((point) =>
        (point.x - line.x2) * unitTangent.x + (point.y - line.y2) * unitTangent.y,
      )) + 24;
      if (clearance > 0) {
        endControl = {
          x: endControl.x + unitTangent.x * clearance,
          y: endControl.y + unitTangent.y * clearance,
        };
      }
    }
  }

  if (startNormal && endNormal && endShape
    && startNormal.x * endNormal.x + startNormal.y * endNormal.y > 0.8) {
    const bounds = shapeBounds(endShape);
    const corners = [
      { x: bounds.x, y: bounds.y },
      { x: bounds.x + bounds.width, y: bounds.y },
      { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
      { x: bounds.x, y: bounds.y + bounds.height },
    ];
    const clearance = Math.max(...corners.map((point) =>
      (point.x - line.x1) * startNormal.x + (point.y - line.y1) * startNormal.y,
    )) + 24;
    const extendedHandleLength = Math.max(handleLength, clearance);
    startControl = {
      x: line.x1 + startNormal.x * extendedHandleLength,
      y: line.y1 + startNormal.y * extendedHandleLength,
    };
  }

  return [startControl, endControl];
}

function flatLinePoints(points: number[]): LinePoint[] {
  const result: LinePoint[] = [];
  for (let index = 0; index + 1 < points.length; index += 2) {
    result.push({ x: points[index]!, y: points[index + 1]! });
  }
  return result;
}

function orthogonalizePath(points: LinePoint[], startPort: LinePort | null, endPort: LinePort | null): LinePoint[] {
  const result: LinePoint[] = [];
  const append = (point: LinePoint) => {
    const previous = result.at(-1);
    if (!previous || Math.abs(previous.x - point.x) > 0.001 || Math.abs(previous.y - point.y) > 0.001) result.push(point);
  };
  append(points[0]!);
  for (let index = 1; index < points.length; index++) {
    const previous = result.at(-1)!;
    const point = points[index]!;
    if (Math.abs(previous.x - point.x) > 0.001 && Math.abs(previous.y - point.y) > 0.001) {
      const axis = index === 2 ? startPort?.axis : index === points.length - 2 ? endPort?.axis : "horizontal";
      append(axis === "vertical" ? { x: previous.x, y: point.y } : { x: point.x, y: previous.y });
    }
    append(point);
  }
  return result;
}

function routeReversesAtPort(path: LinePoint[], startPort: LinePort | null, endPort: LinePort | null) {
  const startStub = path[1];
  const firstPoint = path[2];
  const endStub = path.at(-2);
  const lastPoint = path.at(-3);
  const reverses = (from: LinePoint | undefined, to: LinePoint | undefined, port: LinePort | null) => {
    if (!from || !to || !port) return false;
    const delta = port.axis === "horizontal" ? to.x - from.x : to.y - from.y;
    const aligned = port.axis === "horizontal"
      ? Math.abs(to.y - from.y) < 0.001
      : Math.abs(to.x - from.x) < 0.001;
    return aligned && delta * port.direction < -0.001;
  };
  return {
    start: reverses(startStub, firstPoint, startPort),
    end: reverses(endStub, lastPoint, endPort),
  };
}

function orthogonalBends(
  start: LinePoint,
  end: LinePoint,
  startPort: LinePort | null,
  endPort: LinePort | null,
): LinePoint[] {
  if (startPort && endPort) {
    if (startPort.axis === "horizontal" && endPort.axis === "horizontal") {
      if (Math.abs(start.y - end.y) < 1) return [];
      return [{ x: start.x, y: end.y }];
    }
    if (startPort.axis === "vertical" && endPort.axis === "vertical") {
      if (Math.abs(start.x - end.x) < 1) return [];
      return [{ x: end.x, y: start.y }];
    }
    return startPort.axis === "horizontal"
      ? [{ x: end.x, y: start.y }]
      : [{ x: start.x, y: end.y }];
  }

  if (startPort?.axis === "horizontal") {
    return Math.abs(start.y - end.y) < 1 ? [] : [{ x: end.x, y: start.y }];
  }
  if (startPort?.axis === "vertical") {
    return Math.abs(start.x - end.x) < 1 ? [] : [{ x: start.x, y: end.y }];
  }
  if (endPort?.axis === "horizontal") {
    return Math.abs(start.y - end.y) < 1 ? [] : [{ x: end.x, y: start.y }];
  }
  if (endPort?.axis === "vertical") {
    return Math.abs(start.x - end.x) < 1 ? [] : [{ x: start.x, y: end.y }];
  }
  if (Math.abs(end.y - start.y) < 1 || Math.abs(end.x - start.x) < 1) return [];
  const elbowX = (start.x + end.x) / 2;
  return [{ x: elbowX, y: start.y }, { x: elbowX, y: end.y }];
}

function linePoints(
  line: RoutedLine,
  shapes: DiagramShape[] = [],
  lineObstacles: number[][] = [],
  avoidShapeObstacles = true,
): number[] {
  if (line.route === "straight") return [line.x1, line.y1, line.x2, line.y2];
  if (line.route === "curve") {
    const [control1, control2] = curveControlPoints(line, shapes);
    const length = Math.hypot(line.x2 - line.x1, line.y2 - line.y1);
    const segmentCount = Math.max(24, Math.min(128, Math.ceil(length / 16)));
    return Array.from({ length: segmentCount + 1 }, (_, index) => {
      const t = index / segmentCount;
      const inverse = 1 - t;
      const inverseSquared = inverse * inverse;
      const tSquared = t * t;
      return {
        x: inverseSquared * inverse * line.x1 + 3 * inverseSquared * t * control1.x + 3 * inverse * tSquared * control2.x + tSquared * t * line.x2,
        y: inverseSquared * inverse * line.y1 + 3 * inverseSquared * t * control1.y + 3 * inverse * tSquared * control2.y + tSquared * t * line.y2,
      };
    }).flatMap(({ x, y }) => [x, y]);
  }

  const start = { x: line.x1, y: line.y1 };
  const end = { x: line.x2, y: line.y2 };
  const startPort = linePort(line, "start");
  const endPort = linePort(line, "end");
  const startStub = startPort
    ? {
        x: start.x + (startPort.axis === "horizontal" ? startPort.direction * LINE_STUB_LENGTH : 0),
        y: start.y + (startPort.axis === "vertical" ? startPort.direction * LINE_STUB_LENGTH : 0),
      }
    : start;
  const endStub = endPort
    ? {
        x: end.x + (endPort.axis === "horizontal" ? endPort.direction * LINE_STUB_LENGTH : 0),
        y: end.y + (endPort.axis === "vertical" ? endPort.direction * LINE_STUB_LENGTH : 0),
      }
    : end;
  const fallbackPoints = [startStub, ...orthogonalBends(startStub, endStub, startPort, endPort), endStub];
  if (line.waypoints) {
    let waypoints = line.waypoints;
    let manualPath = orthogonalizePath([start, startStub, ...waypoints, endStub, end], startPort, endPort);
    let reversals = routeReversesAtPort(manualPath, startPort, endPort);
    while (waypoints.length && (reversals.start || reversals.end)) {
      if (reversals.start) waypoints = waypoints.slice(1);
      if (reversals.end) waypoints = waypoints.slice(0, -1);
      manualPath = orthogonalizePath([start, startStub, ...waypoints, endStub, end], startPort, endPort);
      reversals = routeReversesAtPort(manualPath, startPort, endPort);
    }
    if (!waypoints.length) {
      const routedStubs = avoidShapeObstacles ? routeAroundShapes(fallbackPoints, shapes, lineObstacles) : fallbackPoints;
      return [start, ...routedStubs, end].flatMap(({ x, y }) => [x, y]);
    }
    if (!avoidShapeObstacles) return manualPath.flatMap(({ x, y }) => [x, y]);

    const startStubIndex = startPort ? 1 : 0;
    const endStubIndex = endPort ? manualPath.length - 2 : manualPath.length - 1;
    const routedPath = manualPath.slice(0, startStubIndex + 1);
    for (let index = startStubIndex + 1; index <= endStubIndex; index++) {
      const nextLeg = routeAroundShapes(
        [routedPath.at(-1)!, manualPath[index]!],
        shapes,
        lineObstacles,
      );
      routedPath.push(...nextLeg.slice(1));
    }
    if (endPort) routedPath.push(manualPath.at(-1)!);
    return routedPath.flatMap(({ x, y }) => [x, y]);
  }
  if (!avoidShapeObstacles) return [start, ...fallbackPoints, end].flatMap(({ x, y }) => [x, y]);
  const routedStubs = routeAroundShapes(fallbackPoints, shapes, lineObstacles);
  return [start, ...routedStubs, end].flatMap(({ x, y }) => [x, y]);
}

function segmentsCross(a: LinePoint, b: LinePoint, c: LinePoint, d: LinePoint): boolean {
  const cross = (p: LinePoint, q: LinePoint, r: LinePoint) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const onSegment = (point: LinePoint, start: LinePoint, end: LinePoint) =>
    Math.abs(cross(start, end, point)) < 0.001
    && point.x >= Math.min(start.x, end.x) - 0.001
    && point.x <= Math.max(start.x, end.x) + 0.001
    && point.y >= Math.min(start.y, end.y) - 0.001
    && point.y <= Math.max(start.y, end.y) + 0.001;
  const abC = cross(a, b, c);
  const abD = cross(a, b, d);
  const cdA = cross(c, d, a);
  const cdB = cross(c, d, b);
  if (Math.abs(abC) < 0.001 && Math.abs(abD) < 0.001 && Math.abs(cdA) < 0.001 && Math.abs(cdB) < 0.001) {
    const overlapX = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const overlapY = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    return Math.max(overlapX, overlapY) > 0.001;
  }
  return (((abC > 0 && abD < 0) || (abC < 0 && abD > 0))
    && ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0)))
    || onSegment(a, c, d) || onSegment(b, c, d)
    || onSegment(c, a, b) || onSegment(d, a, b);
}

function routeAroundShapes(
  points: LinePoint[],
  shapes: DiagramShape[],
  lineObstacles: number[][],
): LinePoint[] {
  if (!shapes.length || points.length < 2) return points;
  const start = points[0]!;
  const end = points.at(-1)!;
  const obstacles = shapes
    .map((shape) => {
      const bounds = shapeBounds(shape);
      return {
        x: bounds.x - 12,
        y: bounds.y - 12,
        width: bounds.width + 24,
        height: bounds.height + 24,
      };
    });

  const xs = new Set<number>([0, CANVAS_WIDTH, start.x, end.x]);
  const ys = new Set<number>([0, MAX_CANVAS_HEIGHT, start.y, end.y]);
  for (const bounds of obstacles) {
    xs.add(bounds.x);
    xs.add(bounds.x + bounds.width);
    ys.add(bounds.y);
    ys.add(bounds.y + bounds.height);
  }
  const xValues = [...xs].sort((a, b) => a - b);
  const yValues = [...ys].sort((a, b) => a - b);
  const key = (x: number, y: number) => `${xValues.indexOf(x)},${yValues.indexOf(y)}`;
  const isEndpoint = (point: LinePoint) =>
    (Math.abs(point.x - start.x) < 0.001 && Math.abs(point.y - start.y) < 0.001)
    || (Math.abs(point.x - end.x) < 0.001 && Math.abs(point.y - end.y) < 0.001);
  const pointBlocked = (point: LinePoint) => !isEndpoint(point) && obstacles.some((bounds) =>
    point.x > bounds.x && point.x < bounds.x + bounds.width
    && point.y > bounds.y && point.y < bounds.y + bounds.height,
  );
  const segmentBlocked = (a: LinePoint, b: LinePoint) => {
    if (isEndpoint(a) && isEndpoint(b)) return false;
    return obstacles.some((bounds) => {
      if (Math.abs(a.y - b.y) < 0.001) {
        if (a.y <= bounds.y || a.y >= bounds.y + bounds.height) return false;
        return Math.max(Math.min(a.x, b.x), bounds.x) < Math.min(Math.max(a.x, b.x), bounds.x + bounds.width);
      }
      if (Math.abs(a.x - b.x) < 0.001) {
        if (a.x <= bounds.x || a.x >= bounds.x + bounds.width) return false;
        return Math.max(Math.min(a.y, b.y), bounds.y) < Math.min(Math.max(a.y, b.y), bounds.y + bounds.height);
      }
      return false;
    });
  };
  const crossingCount = (a: LinePoint, b: LinePoint) => lineObstacles.reduce((count, path) => {
    let crossings = 0;
    for (let index = 0; index + 3 < path.length; index += 2) {
      if (segmentsCross(a, b, { x: path[index]!, y: path[index + 1]! }, { x: path[index + 2]!, y: path[index + 3]! })) {
        crossings++;
      }
    }
    return count + crossings;
  }, 0);

  const fallbackIsClear = points.slice(1).every((point, index) => {
    const previous = points[index]!;
    return !segmentBlocked(previous, point) && crossingCount(previous, point) === 0;
  });
  if (fallbackIsClear) return points;

  const nodes = new Map<string, LinePoint>();
  for (const x of xValues) for (const y of yValues) {
    const point = { x, y };
    if (!pointBlocked(point)) nodes.set(key(x, y), point);
  }
  const startKey = key(start.x, start.y);
  const endKey = key(end.x, end.y);
  if (!nodes.has(startKey)) nodes.set(startKey, start);
  if (!nodes.has(endKey)) nodes.set(endKey, end);

  type Direction = "horizontal" | "vertical" | "none";
  type SearchState = { nodeKey: string; direction: Direction };
  const stateKey = (nodeKey: string, direction: Direction) => `${nodeKey}|${direction}`;
  const states = new Map<string, SearchState>();
  const startStateKey = stateKey(startKey, "none");
  states.set(startStateKey, { nodeKey: startKey, direction: "none" });
  const open = new Map<string, number>([[startStateKey, 0]]);
  const closed = new Set<string>();
  const previous = new Map<string, string>();
  let found: string | null = null;

  while (open.size) {
    const currentStateKey = [...open.entries()].sort((a, b) => {
      const pointA = nodes.get(states.get(a[0])!.nodeKey)!;
      const pointB = nodes.get(states.get(b[0])!.nodeKey)!;
      const estimateA = a[1] + Math.abs(pointA.x - end.x) + Math.abs(pointA.y - end.y);
      const estimateB = b[1] + Math.abs(pointB.x - end.x) + Math.abs(pointB.y - end.y);
      return estimateA - estimateB;
    })[0]![0];
    const currentState = states.get(currentStateKey)!;
    if (currentState.nodeKey === endKey) { found = currentStateKey; break; }
    const currentCost = open.get(currentStateKey)!;
    open.delete(currentStateKey);
    if (closed.has(currentStateKey)) continue;
    closed.add(currentStateKey);
    const current = nodes.get(currentState.nodeKey)!;
    const xIndex = xValues.indexOf(current.x);
    const yIndex = yValues.indexOf(current.y);
    const neighbors: LinePoint[] = [];
    if (xIndex > 0) neighbors.push({ x: xValues[xIndex - 1]!, y: current.y });
    if (xIndex + 1 < xValues.length) neighbors.push({ x: xValues[xIndex + 1]!, y: current.y });
    if (yIndex > 0) neighbors.push({ x: current.x, y: yValues[yIndex - 1]! });
    if (yIndex + 1 < yValues.length) neighbors.push({ x: current.x, y: yValues[yIndex + 1]! });

    for (const neighbor of neighbors) {
      const neighborKey = key(neighbor.x, neighbor.y);
      if (!nodes.has(neighborKey)) continue;
      if (segmentBlocked(current, neighbor)) continue;
      const direction: Direction = Math.abs(current.y - neighbor.y) < 0.001 ? "horizontal" : "vertical";
      const nextStateKey = stateKey(neighborKey, direction);
      if (closed.has(nextStateKey)) continue;
      const nextCost = currentCost
        + Math.abs(neighbor.x - current.x) + Math.abs(neighbor.y - current.y)
        + (currentState.direction !== "none" && currentState.direction !== direction ? 120 : 0)
        + crossingCount(current, neighbor) * 10000;
      if (nextCost < (open.get(nextStateKey) ?? Number.POSITIVE_INFINITY)) {
        states.set(nextStateKey, { nodeKey: neighborKey, direction });
        open.set(nextStateKey, nextCost);
        previous.set(nextStateKey, currentStateKey);
      }
    }
  }

  if (!found) return points;
  const route: LinePoint[] = [];
  for (let current: string | null = found; current; current = previous.get(current) ?? null) {
    route.unshift(nodes.get(states.get(current)!.nodeKey)!);
  }

  const simplified: LinePoint[] = [];
  for (const point of route) {
    if (!simplified.length) {
      simplified.push(point);
      continue;
    }
    const previousPoint = simplified.at(-1)!;
    if (Math.abs(previousPoint.x - point.x) < 0.001 && Math.abs(previousPoint.y - point.y) < 0.001) continue;
    if (simplified.length >= 2) {
      const before = simplified.at(-2)!;
      const sameHorizontal = Math.abs(before.y - previousPoint.y) < 0.001 && Math.abs(previousPoint.y - point.y) < 0.001;
      const sameVertical = Math.abs(before.x - previousPoint.x) < 0.001 && Math.abs(previousPoint.x - point.x) < 0.001;
      if (sameHorizontal || sameVertical) simplified.pop();
    }
    simplified.push(point);
  }
  return simplified;
}

function routeLinePaths(
  lines: DiagramLine[],
  shapes: DiagramShape[],
  avoidShapeObstacles = true,
): Map<string, number[]> {
  const paths = new Map<string, number[]>();
  const obstacles: number[][] = [];
  for (const line of lines) {
    const points = linePoints(line, shapes, obstacles, avoidShapeObstacles);
    paths.set(line.id, points);
    obstacles.push(points);
  }
  return paths;
}

function routeIntersectsShapes(
  route: LinePoint[],
  shapes: DiagramShape[],
  startEndpointAttached: boolean,
  endEndpointAttached: boolean,
): boolean {
  const obstacles = shapes.map((shape) => {
    const bounds = shapeBounds(shape);
    return { left: bounds.x - 12, right: bounds.x + bounds.width + 12, top: bounds.y - 12, bottom: bounds.y + bounds.height + 12 };
  });
  return route.slice(1).some((point, index) => {
    if ((index === 0 && startEndpointAttached) || (index === route.length - 2 && endEndpointAttached)) return false;
    const previous = route[index]!;
    return obstacles.some((bounds) => {
      if (Math.abs(previous.y - point.y) < 0.001) {
        return previous.y > bounds.top && previous.y < bounds.bottom
          && Math.max(Math.min(previous.x, point.x), bounds.left) < Math.min(Math.max(previous.x, point.x), bounds.right);
      }
      if (Math.abs(previous.x - point.x) < 0.001) {
        return previous.x > bounds.left && previous.x < bounds.right
          && Math.max(Math.min(previous.y, point.y), bounds.top) < Math.min(Math.max(previous.y, point.y), bounds.bottom);
      }
      return false;
    });
  });
}

function moveRouteSegment(
  points: number[],
  segmentIndex: number,
  dx: number,
  dy: number,
  shapes: DiagramShape[] = [],
  startEndpointAttached = false,
  endEndpointAttached = false,
): DiagramPoint[] | null {
  const route = flatLinePoints(points);
  if (segmentIndex < 1 || segmentIndex > route.length - 3) return null;
  const start = route[segmentIndex]!;
  const end = route[segmentIndex + 1]!;
  const startIsStub = segmentIndex === 1;
  const endIsStub = segmentIndex + 1 === route.length - 2;
  const horizontal = Math.abs(start.y - end.y) < 0.001;
  const coordinate = horizontal ? start.y : start.x;
  const offset = horizontal
    ? Math.max(-Math.min(start.y, end.y), Math.min(MAX_CANVAS_HEIGHT - Math.max(start.y, end.y), dy))
    : Math.max(-Math.min(start.x, end.x), Math.min(CANVAS_WIDTH - Math.max(start.x, end.x), dx));
  const target = coordinate + offset;
  const moveTo = (nextCoordinate: number) => {
    const movedRoute = route.map((point) => ({ ...point }));
    const movedStart = movedRoute[segmentIndex]!;
    const movedEnd = movedRoute[segmentIndex + 1]!;
    if (horizontal) {
      if (startIsStub) movedRoute.splice(segmentIndex + 1, 0, { x: movedStart.x, y: nextCoordinate });
      else movedStart.y = nextCoordinate;
      if (endIsStub) movedRoute.splice(movedRoute.length - 2, 0, { x: movedEnd.x, y: nextCoordinate });
      else movedEnd.y = nextCoordinate;
    } else {
      if (startIsStub) movedRoute.splice(segmentIndex + 1, 0, { x: nextCoordinate, y: movedStart.y });
      else movedStart.x = nextCoordinate;
      if (endIsStub) movedRoute.splice(movedRoute.length - 2, 0, { x: nextCoordinate, y: movedEnd.y });
      else movedEnd.x = nextCoordinate;
    }
    return movedRoute;
  };

  let movedRoute = moveTo(target);
  if (shapes.length && !routeIntersectsShapes(route, shapes, startEndpointAttached, endEndpointAttached)) {
    const direction = Math.sign(offset);
    const boundaries = shapes.flatMap((shape) => {
      const bounds = shapeBounds(shape);
      const low = horizontal ? bounds.y - 12 : bounds.x - 12;
      const high = horizontal ? bounds.y + bounds.height + 12 : bounds.x + bounds.width + 12;
      return [low, high];
    }).filter((boundary) => direction > 0
      ? boundary > coordinate && boundary < target
      : boundary < coordinate && boundary > target)
      .sort((a, b) => direction > 0 ? a - b : b - a);
    for (const candidate of [...new Set([...boundaries, target])]) {
      const candidateRoute = moveTo(candidate);
      if (routeIntersectsShapes(candidateRoute, shapes, startEndpointAttached, endEndpointAttached)) break;
      movedRoute = candidateRoute;
    }
  }
  return movedRoute.slice(2, -2);
}

function moveRouteBend(
  points: number[],
  bendIndex: number,
  x: number,
  y: number,
  shapes: DiagramShape[] = [],
  startEndpointAttached = false,
  endEndpointAttached = false,
): DiagramPoint[] | null {
  const route = flatLinePoints(points);
  const routeIndex = bendIndex + 2;
  const previous = route[routeIndex - 1];
  const bend = route[routeIndex];
  const next = route[routeIndex + 1];
  if (!previous || !bend || !next) return null;

  const dx = x - bend.x;
  const dy = y - bend.y;
  const incomingVertical = Math.abs(previous.x - bend.x) < 0.001;
  const outgoingVertical = Math.abs(bend.x - next.x) < 0.001;
  const verticalSegmentIndex = incomingVertical
    ? outgoingVertical ? null : routeIndex - 1
    : outgoingVertical ? routeIndex : null;
  const horizontalSegmentIndex = incomingVertical
    ? outgoingVertical ? null : routeIndex
    : outgoingVertical ? routeIndex - 1 : null;
  const segmentIndex = Math.abs(dx) >= Math.abs(dy) ? verticalSegmentIndex : horizontalSegmentIndex;
  if (segmentIndex == null) return null;
  return moveRouteSegment(points, segmentIndex, dx, dy, shapes, startEndpointAttached, endEndpointAttached);
}

function constrainRouteBend(points: number[], bendIndex: number, x: number, y: number): LinePoint | null {
  const original = flatLinePoints(points)[bendIndex + 2];
  if (!original) return null;
  return Math.abs(x - original.x) >= Math.abs(y - original.y)
    ? { x, y: original.y }
    : { x: original.x, y };
}

function reflowEndpointWaypoints(
  line: DiagramLine,
  points: number[],
  endpoint: "start" | "end",
  patch: Partial<DiagramLine>,
): DiagramPoint[] | null | undefined {
  if (line.route !== "orthogonal" || line.waypoints == null) return undefined;
  if (line.waypoints.length === 0) return null;

  const route = flatLinePoints(points);
  const adjacentPoints = endpoint === "start"
    ? [route[1], route[2]]
    : [route.at(-3), route.at(-2)];
  const [segmentStart, segmentEnd] = adjacentPoints;
  if (!segmentStart || !segmentEnd) return line.waypoints;

  const updatedLine = { ...line, ...patch };
  const port = linePort(updatedLine, endpoint);
  const x = endpoint === "start" ? updatedLine.x1 : updatedLine.x2;
  const y = endpoint === "start" ? updatedLine.y1 : updatedLine.y2;
  const stub = port
    ? {
        x: x + (port.axis === "horizontal" ? port.direction * LINE_STUB_LENGTH : 0),
        y: y + (port.axis === "vertical" ? port.direction * LINE_STUB_LENGTH : 0),
      }
    : { x, y };
  const waypoints = line.waypoints.map((point) => ({ ...point }));
  const waypointIndex = endpoint === "start" ? 0 : waypoints.length - 1;
  const adjacentWaypoint = waypoints[waypointIndex]!;
  waypoints[waypointIndex] = Math.abs(segmentStart.y - segmentEnd.y) < 0.001
    ? { ...adjacentWaypoint, y: stub.y }
    : { ...adjacentWaypoint, x: stub.x };
  return waypoints;
}

function rectsIntersect(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

function findOpenPosition(
  shapes: DiagramShape[],
  width: number,
  height: number,
): { x: number; y: number } | null {
  const padding = 36;
  const gap = 24;
  const maxX = Math.max(0, CANVAS_WIDTH - width);
  const maxY = Math.max(0, MAX_CANVAS_HEIGHT - height);
  const occupiedBounds = shapes.map(shapeBounds);
  const positions = (start: number, max: number, step: number) => {
    const values = [Math.min(start, max)];
    for (let value = start + step; value <= max; value += step) values.push(value);
    if (values.at(-1)! < max) values.push(max);
    return values;
  };
  const xPositions = positions(padding, maxX, width + gap);
  const yPositions = positions(padding, maxY, height + gap);

  for (const y of yPositions) {
    for (const x of xPositions) {
      const candidate = {
        x: x - gap / 2,
        y: y - gap / 2,
        width: width + gap,
        height: height + gap,
      };
      if (occupiedBounds.every((bounds) => !rectsIntersect(candidate, bounds))) {
        return { x, y };
      }
    }
  }
  return null;
}

function isAdditiveSelection(event: { evt: Event }): boolean {
  return event.evt instanceof MouseEvent && (event.evt.ctrlKey || event.evt.metaKey || event.evt.shiftKey);
}

function polylineIntersectsRect(points: number[], rect: { x: number; y: number; width: number; height: number }): boolean {
  for (let index = 0; index + 3 < points.length; index += 2) {
    const x1 = points[index]!; const y1 = points[index + 1]!; const x2 = points[index + 2]!; const y2 = points[index + 3]!;
    const dx = x2 - x1; const dy = y2 - y1;
    let t0 = 0; let t1 = 1;
    const p = [-dx, dx, -dy, dy];
    const q = [x1 - rect.x, rect.x + rect.width - x1, y1 - rect.y, rect.y + rect.height - y1];
    let intersects = true;
    for (let edge = 0; edge < 4; edge++) {
      if (Math.abs(p[edge]!) < 0.0001) { if (q[edge]! < 0) intersects = false; }
      else {
        const ratio = q[edge]! / p[edge]!;
        if (p[edge]! < 0) t0 = Math.max(t0, ratio); else t1 = Math.min(t1, ratio);
      }
    }
    if (intersects && t0 <= t1) return true;
  }
  return false;
}

function makeShape(kind: DiagramShapeKind, index: number): DiagramShape {
  const sizes: Record<DiagramShapeKind, [number, number]> = {
    rectangle: [180, 88], ellipse: [150, 92], circle: [110, 110], triangle: [130, 112],
    diamond: [140, 110], pentagon: [130, 120], hexagon: [140, 112],
  };
  const [width, height] = sizes[kind];
  const column = index % 4;
  const row = Math.floor(index / 4);
  return {
    id: crypto.randomUUID(), kind, x: Math.max(0, 36 + column * 210), y: 36 + row * 160,
    width, height, rotation: 0, text: kind === "rectangle" ? "Text" : "",
    font_size: 16, text_color: "#0f172a", bold: false, italic: false, text_align: "center", text_vertical_align: "middle", fill: "#ffffff",
    stroke: "#334155", stroke_width: 2,
  };
}

function makeIcon(name: DiagramIconName, index: number): DiagramShape {
  const shape = makeShape("rectangle", index);
  return {
    ...shape,
    kind: "icon",
    icon_name: name,
    width: 88,
    height: 88,
    text: "",
    fill: "#ffffff",
    stroke: "#ffffff",
    stroke_width: 2,
  };
}

function makeImageShape(index: number, y: number): DiagramShape {
  const shape = makeShape("rectangle", index);
  return {
    ...shape,
    kind: "image",
    x: 40 + (index % 4) * 260,
    y,
    width: 220,
    height: 150,
    text: "",
    fill: "#f8fafc",
    stroke: "#94a3b8",
    stroke_width: 1,
    image_url: null,
  };
}

function makeInfographicTemplate(
  template: InfographicTemplate,
  firstIndex: number,
  y: number,
): { shapes: DiagramShape[]; connectors: DiagramConnector[] } {
  let index = firstIndex;
  const shapes: DiagramShape[] = [];
  const connectors: DiagramConnector[] = [];
  type ShapeStyle = Partial<Pick<DiagramShape, "font_size" | "text_color" | "bold" | "text_align" | "text_vertical_align" | "stroke" | "stroke_width">>;
  const addShape = (
    x: number,
    top: number,
    width: number,
    height: number,
    text: string,
    fill: string,
    kind: DiagramShapeKind = "rectangle",
    style: ShapeStyle = {},
  ) => {
    const shape = {
      ...makeShape(kind, index++),
      x,
      y: top,
      width,
      height,
      text,
      fill,
      stroke: "#cbd5e1",
      stroke_width: 1,
      text_color: "#0f172a",
      font_size: template === "stats" ? 22 : 18,
      bold: true,
      ...style,
    };
    shapes.push(shape);
    return shape;
  };
  const addIcon = (name: DiagramIconName, x: number, top: number, size: number, color: string) => {
    const shape = { ...makeIcon(name, index++), x, y: top, width: size, height: size, text_color: color };
    shapes.push(shape);
    return shape;
  };
  const addHeading = (title: string, subtitle: string) => {
    addShape(50, y, 1500, 38, title, "#ffffff", "rectangle", {
      font_size: 28, text_color: "#0f172a", stroke: "#ffffff", text_align: "left",
    });
    addShape(50, y + 42, 1500, 28, subtitle, "#ffffff", "rectangle", {
      font_size: 15, text_color: "#64748b", stroke: "#ffffff", text_align: "left", bold: false,
    });
  };

  if (template === "process") {
    const steps = [
      { title: "Discover", body: "Align on the problem and define a clear goal.", tag: "DEFINE THE GOAL", icon: "search" as const, fill: "#eff6ff", accent: "#2563eb" },
      { title: "Create", body: "Turn the plan into a thoughtful solution.", tag: "MAKE IT REAL", icon: "workflow" as const, fill: "#ecfdf5", accent: "#059669" },
      { title: "Validate", body: "Test assumptions and improve what matters.", tag: "LEARN & REFINE", icon: "check" as const, fill: "#fffbeb", accent: "#d97706" },
      { title: "Deliver", body: "Launch confidently and measure the outcome.", tag: "MAKE AN IMPACT", icon: "rocket" as const, fill: "#fdf2f8", accent: "#db2777" },
    ];
    addHeading("From idea to impact", "A simple, repeatable path from the first question to a measurable result.");
    const cards = steps.map((step, stepIndex) =>
      addShape(40 + stepIndex * 390, y + 100, 350, 280, "", step.fill, "rectangle", { stroke: step.accent, stroke_width: 2 }),
    );
    steps.forEach((step, stepIndex) => {
      const x = 40 + stepIndex * 390;
      addShape(x, y + 100, 350, 8, "", step.accent, "rectangle", { stroke: step.accent });
      addShape(x + 20, y + 123, 46, 46, String(stepIndex + 1).padStart(2, "0"), step.accent, "circle", {
        font_size: 16, text_color: "#ffffff", stroke: step.accent,
      });
      addIcon(step.icon, x + 282, y + 125, 42, step.accent);
      addShape(x + 22, y + 185, 306, 42, step.title, step.fill, "rectangle", {
        font_size: 23, text_color: "#0f172a", stroke: step.fill, text_align: "left",
      });
      addShape(x + 22, y + 230, 306, 68, step.body, step.fill, "rectangle", {
        font_size: 15, text_color: "#475569", stroke: step.fill, text_align: "left", bold: false,
      });
      addShape(x + 22, y + 332, 190, 28, step.tag, step.accent, "rectangle", {
        font_size: 11, text_color: "#ffffff", stroke: step.accent,
      });
    });
    cards.slice(0, -1).forEach((source, position) => {
      connectors.push({
        id: crypto.randomUUID(),
        source_id: source.id,
        target_id: cards[position + 1]!.id,
        color: steps[position]!.accent,
        stroke_width: 3,
        arrow: true,
        label: "",
      });
    });
  } else if (template === "timeline") {
    const events = [
      { phase: "PHASE 01", title: "Kickoff", body: "Set the direction and bring everyone together.", fill: "#eff6ff", accent: "#2563eb" },
      { phase: "PHASE 02", title: "First steps", body: "Turn priorities into visible progress.", fill: "#ecfdf5", accent: "#059669" },
      { phase: "PHASE 03", title: "Key moment", body: "Review what is working and adapt.", fill: "#fffbeb", accent: "#d97706" },
      { phase: "PHASE 04", title: "Looking ahead", body: "Celebrate the outcome and plan what is next.", fill: "#fdf2f8", accent: "#db2777" },
    ];
    addHeading("A journey worth sharing", "Mark the moments, decisions, and milestones that move the story forward.");
    events.forEach((event, eventIndex) => {
      const x = 50 + eventIndex * 390;
      addShape(x, y + 90, 330, 150, "", event.fill, "rectangle", { stroke: event.accent, stroke_width: 2 });
      addShape(x + 18, y + 104, 294, 25, event.phase, event.fill, "rectangle", {
        font_size: 12, text_color: event.accent, stroke: event.fill, text_align: "left",
      });
      addShape(x + 18, y + 137, 294, 36, event.title, event.fill, "rectangle", {
        font_size: 22, text_color: "#0f172a", stroke: event.fill, text_align: "left",
      });
      addShape(x + 18, y + 177, 294, 48, event.body, event.fill, "rectangle", {
        font_size: 14, text_color: "#475569", stroke: event.fill, text_align: "left", bold: false,
      });
    });
    addShape(215, y + 280, 1170, 5, "", "#cbd5e1", "rectangle", { stroke: "#cbd5e1" });
    events.forEach((event, eventIndex) => {
      const center = 215 + eventIndex * 390;
      addShape(center - 2, y + 240, 4, 20, "", event.accent, "rectangle", { stroke: event.accent });
      addShape(center - 25, y + 255, 50, 50, String(eventIndex + 1).padStart(2, "0"), event.accent, "circle", {
        font_size: 15, text_color: "#ffffff", stroke: "#ffffff", stroke_width: 3,
      });
    });
  } else if (template === "comparison") {
    const options = [
      {
        title: "Option A",
        subtitle: "A flexible starting point",
        fill: "#eff6ff",
        accent: "#2563eb",
        icon: "layers" as const,
        values: ["2 weeks", "Low", "Included", "Flexible"],
      },
      {
        title: "Option B",
        subtitle: "A more tailored approach",
        fill: "#ecfdf5",
        accent: "#059669",
        icon: "target" as const,
        values: ["6 weeks", "Medium", "Optional", "Structured"],
      },
    ];
    const features = ["Setup time", "Learning curve", "Support", "Flexibility"];
    addHeading("Compare what matters", "Put the key differences side by side to make the trade-offs easy to see.");
    options.forEach((option, optionIndex) => {
      const x = optionIndex === 0 ? 70 : 930;
      addShape(x, y + 90, 600, 350, "", "#f8fafc", "rectangle", { stroke: option.accent, stroke_width: 2 });
      addShape(x, y + 90, 600, 70, option.title, option.accent, "rectangle", {
        font_size: 24, text_color: "#ffffff", stroke: option.accent, text_align: "left",
      });
      addShape(x + 20, y + 164, 540, 27, option.subtitle, "#f8fafc", "rectangle", {
        font_size: 14, text_color: "#475569", stroke: "#f8fafc", text_align: "left", bold: false,
      });
      addIcon(option.icon, x + 525, y + 103, 42, "#ffffff");
      features.forEach((feature, featureIndex) => {
        const rowY = y + 200 + featureIndex * 48;
        addShape(x + 18, rowY, 564, 40, feature, "#ffffff", "rectangle", {
          font_size: 14, text_color: "#334155", stroke: "#e2e8f0", text_align: "left", bold: false,
        });
        addShape(x + 390, rowY + 5, 170, 30, option.values[featureIndex]!, option.fill, "rectangle", {
          font_size: 13, text_color: option.accent, stroke: option.fill,
        });
      });
    });
    addShape(760, y + 225, 80, 80, "VS", "#0f172a", "circle", {
      font_size: 18, text_color: "#ffffff", stroke: "#ffffff", stroke_width: 4,
    });
  } else if (template === "stats") {
    const metrics = [
      { label: "Engagement", value: "75%", progress: 0.75, icon: "activity" as const, accent: "#2563eb", fill: "#eff6ff", trend: "ON TRACK" },
      { label: "Completion", value: "60%", progress: 0.6, icon: "check" as const, accent: "#059669", fill: "#ecfdf5", trend: "GROWING" },
      { label: "Satisfaction", value: "42%", progress: 0.42, icon: "heart" as const, accent: "#d97706", fill: "#fffbeb", trend: "IN PROGRESS" },
      { label: "Reach", value: "28%", progress: 0.28, icon: "users-round" as const, accent: "#db2777", fill: "#fdf2f8", trend: "NEW" },
    ];
    addHeading("The numbers behind the story", "Bring your most meaningful measures together in one clear snapshot.");
    metrics.forEach((metric, metricIndex) => {
      const x = 40 + metricIndex * 390;
      addShape(x, y + 90, 350, 300, "", "#ffffff", "rectangle", { stroke: "#e2e8f0", stroke_width: 2 });
      addShape(x, y + 90, 350, 8, "", metric.accent, "rectangle", { stroke: metric.accent });
      addShape(x + 22, y + 112, 52, 52, "", metric.fill, "circle", { stroke: metric.fill });
      addIcon(metric.icon, x + 32, y + 122, 32, metric.accent);
      addShape(x + 226, y + 122, 102, 27, metric.trend, metric.fill, "rectangle", {
        font_size: 10, text_color: metric.accent, stroke: metric.fill,
      });
      addShape(x + 22, y + 180, 306, 66, metric.value, "#ffffff", "rectangle", {
        font_size: 42, text_color: "#0f172a", stroke: "#ffffff", text_align: "left",
      });
      addShape(x + 22, y + 246, 306, 34, metric.label, "#ffffff", "rectangle", {
        font_size: 17, text_color: "#475569", stroke: "#ffffff", text_align: "left",
      });
      addShape(x + 22, y + 302, 306, 12, "", "#e2e8f0", "rectangle", { stroke: "#e2e8f0" });
      addShape(x + 22, y + 302, 306 * metric.progress, 12, "", metric.accent, "rectangle", { stroke: metric.accent });
      addShape(x + 22, y + 328, 306, 25, "Example value - replace with your data", "#ffffff", "rectangle", {
        font_size: 11, text_color: "#64748b", stroke: "#ffffff", text_align: "left", bold: false,
      });
    });
  } else if (template === "swot") {
    const areas = [
      { title: "Strengths", icon: "award" as const, detail: "Strong capabilities\nTrusted expertise\nClear differentiators", x: 60, top: y + 95, fill: "#eff6ff", accent: "#2563eb" },
      { title: "Weaknesses", icon: "search" as const, detail: "Skills to develop\nResource constraints\nProcesses to improve", x: 810, top: y + 95, fill: "#fff7ed", accent: "#ea580c" },
      { title: "Opportunities", icon: "lightbulb" as const, detail: "Emerging market needs\nNew partnerships\nRoom to innovate", x: 60, top: y + 270, fill: "#ecfdf5", accent: "#059669" },
      { title: "Threats", icon: "shield-check" as const, detail: "Competitive pressure\nChanging expectations\nExternal risks", x: 810, top: y + 270, fill: "#fdf2f8", accent: "#db2777" },
    ];
    addHeading("SWOT analysis", "Map internal strengths and weaknesses alongside external opportunities and threats.");
    areas.forEach((area) => {
      addShape(area.x, area.top, 730, 150, "", area.fill, "rectangle", { stroke: area.accent, stroke_width: 2 });
      addIcon(area.icon, area.x + 22, area.top + 22, 38, area.accent);
      addShape(area.x + 76, area.top + 15, 620, 35, area.title, area.fill, "rectangle", {
        font_size: 20, text_color: area.accent, stroke: area.fill, text_align: "left",
      });
      addShape(area.x + 76, area.top + 54, 620, 82, area.detail, area.fill, "rectangle", {
        font_size: 15, text_color: "#475569", stroke: area.fill, text_align: "left", bold: false,
      });
    });
  } else if (template === "funnel") {
    const stages = [
      { label: "01  AWARENESS - Reach the right audience", width: 1420, fill: "#2563eb" },
      { label: "02  INTEREST - Spark curiosity and engagement", width: 1180, fill: "#0891b2" },
      { label: "03  CONSIDERATION - Show the value", width: 940, fill: "#059669" },
      { label: "04  ACTION - Turn intent into results", width: 700, fill: "#d97706" },
    ];
    addHeading("From awareness to action", "Show how an audience, idea, or opportunity moves through each stage.");
    stages.forEach((stage, stageIndex) => {
      addShape((CANVAS_WIDTH - stage.width) / 2, y + 100 + stageIndex * 78, stage.width, 64, stage.label, stage.fill, "rectangle", {
        font_size: 16, text_color: "#ffffff", stroke: stage.fill, stroke_width: 2,
      });
    });
  } else if (template === "cycle") {
    const steps = [
      { title: "Plan", body: "Choose a goal and agree on the next move.", icon: "target" as const, fill: "#eff6ff", accent: "#2563eb" },
      { title: "Act", body: "Put the plan into motion.", icon: "rocket" as const, fill: "#ecfdf5", accent: "#059669" },
      { title: "Learn", body: "Review results and capture insights.", icon: "search" as const, fill: "#fffbeb", accent: "#d97706" },
      { title: "Adapt", body: "Refine the approach and begin again.", icon: "sparkles" as const, fill: "#fdf2f8", accent: "#db2777" },
    ];
    addHeading("A cycle of continuous improvement", "Repeat the loop: make progress, learn from it, and adapt.");
    const positions = [
      { x: 170, top: y + 100 },
      { x: 900, top: y + 100 },
      { x: 900, top: y + 280 },
      { x: 170, top: y + 280 },
    ];
    const cards = steps.map((step, stepIndex) => {
      const { x, top } = positions[stepIndex]!;
      const card = addShape(x, top, 530, 125, "", step.fill, "rectangle", { stroke: step.accent, stroke_width: 2 });
      addShape(x, top, 530, 8, "", step.accent, "rectangle", { stroke: step.accent });
      addShape(x + 22, top + 23, 46, 46, String(stepIndex + 1), step.accent, "circle", {
        font_size: 16, text_color: "#ffffff", stroke: step.accent,
      });
      addIcon(step.icon, x + 458, top + 32, 38, step.accent);
      addShape(x + 84, top + 19, 350, 34, step.title, step.fill, "rectangle", {
        font_size: 21, text_color: "#0f172a", stroke: step.fill, text_align: "left",
      });
      addShape(x + 84, top + 56, 350, 48, step.body, step.fill, "rectangle", {
        font_size: 14, text_color: "#475569", stroke: step.fill, text_align: "left", bold: false,
      });
      return card;
    });
    cards.forEach((source, stepIndex) => {
      connectors.push({
        id: crypto.randomUUID(),
        source_id: source.id,
        target_id: cards[(stepIndex + 1) % cards.length]!.id,
        color: steps[stepIndex]!.accent,
        stroke_width: 3,
        arrow: true,
        label: "",
      });
    });
  } else {
    const addOrgNode = (
      x: number,
      top: number,
      width: number,
      title: string,
      detail: string,
      icon: DiagramIconName,
      fill: string,
      accent: string,
    ) => {
      const card = addShape(x, top, width, 84, "", fill, "rectangle", { stroke: accent, stroke_width: 2 });
      addIcon(icon, x + 16, top + 26, 32, accent);
      addShape(x + 58, top + 11, width - 74, 30, title, fill, "rectangle", {
        font_size: 17, text_color: "#0f172a", stroke: fill, text_align: "left",
      });
      addShape(x + 58, top + 42, width - 74, 30, detail, fill, "rectangle", {
        font_size: 12, text_color: "#475569", stroke: fill, text_align: "left", bold: false,
      });
      return card;
    };
    addHeading("How the team fits together", "Clarify ownership, collaboration, and who supports each part of the work.");
    const leadership = addOrgNode(575, y + 95, 450, "Leadership", "Sets vision and priorities", "users-round", "#eff6ff", "#2563eb");
    const product = addOrgNode(200, y + 220, 400, "Product", "Builds the right solution", "workflow", "#ecfdf5", "#059669");
    const operations = addOrgNode(1000, y + 220, 400, "Operations", "Connects plans to delivery", "compass", "#ecfdf5", "#059669");
    const teams = [
      addOrgNode(60, y + 345, 320, "Research", "Finds user needs", "search", "#fffbeb", "#d97706"),
      addOrgNode(420, y + 345, 320, "Design", "Shapes the experience", "sparkles", "#fffbeb", "#d97706"),
      addOrgNode(860, y + 345, 320, "Engineering", "Delivers the product", "code-2", "#fdf2f8", "#db2777"),
      addOrgNode(1220, y + 345, 320, "Customer success", "Supports customers", "heart", "#fdf2f8", "#db2777"),
    ];
    const relationships: Array<[DiagramShape, DiagramShape]> = [
      [leadership, product],
      [leadership, operations],
      [product, teams[0]!],
      [product, teams[1]!],
      [operations, teams[2]!],
      [operations, teams[3]!],
    ];
    relationships.forEach(([source, target]) => connectors.push({
        id: crypto.randomUUID(),
        source_id: source.id,
        target_id: target.id,
        color: "#94a3b8",
        stroke_width: 2,
        arrow: false,
        label: "",
    }));
  }
  return { shapes, connectors };
}

function rotatePoint(x: number, y: number, degrees: number): [number, number] {
  const radians = (degrees * Math.PI) / 180;
  return [x * Math.cos(radians) - y * Math.sin(radians), x * Math.sin(radians) + y * Math.cos(radians)];
}

function raySegmentDistance(dx: number, dy: number, a: [number, number], b: [number, number]): number | null {
  const sx = b[0] - a[0];
  const sy = b[1] - a[1];
  const cross = dx * sy - dy * sx;
  if (Math.abs(cross) < 0.0001) return null;
  const t = (a[0] * sy - a[1] * sx) / cross;
  const u = (a[0] * dy - a[1] * dx) / cross;
  return t > 0 && u >= 0 && u <= 1 ? t : null;
}

/** Find the shape boundary in the direction of another shape, honoring rotation. */
function boundaryPoint(shape: DiagramShape, toward: DiagramShape): [number, number] {
  const cx = shape.x + shape.width / 2;
  const cy = shape.y + shape.height / 2;
  const tx = toward.x + toward.width / 2;
  const ty = toward.y + toward.height / 2;
  const [dx, dy] = rotatePoint(tx - cx, ty - cy, -shape.rotation);
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return [cx, cy + shape.height / 2];
  const hw = shape.width / 2;
  const hh = shape.height / 2;
  let distance: number;
  if (shape.kind === "ellipse" || shape.kind === "circle") {
    distance = 1 / Math.sqrt((dx * dx) / (hw * hw) + (dy * dy) / (hh * hh));
  } else if (shape.kind === "diamond") {
    distance = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  } else if (shape.kind !== "rectangle" && shape.kind !== "icon" && shape.kind !== "image") {
    const vertices: [number, number][] = shape.kind === "triangle"
      ? [[0, -hh], [hw, hh], [-hw, hh]]
      : Array.from({ length: shape.kind === "pentagon" ? 5 : 6 }, (_, index) => {
            const angle = -Math.PI / 2 + (index * 2 * Math.PI) / (shape.kind === "pentagon" ? 5 : 6);
            return [Math.cos(angle) * hw, Math.sin(angle) * hh] as [number, number];
          });
    const intersections = vertices.map((point, index) => raySegmentDistance(dx, dy, point, vertices[(index + 1) % vertices.length]!)).filter((n): n is number => n !== null);
    distance = intersections.length ? Math.min(...intersections) : 0;
  } else {
    distance = Math.min(hw / Math.max(Math.abs(dx), 0.0001), hh / Math.max(Math.abs(dy), 0.0001));
  }
  const localX = dx * distance;
  const localY = dy * distance;
  const [worldX, worldY] = rotatePoint(localX, localY, shape.rotation);
  return [cx + worldX, cy + worldY];
}

function ShapeDrawing({ shape }: { shape: DiagramShape }) {
  if (shape.kind === "icon" || shape.kind === "image") {
    return <Rect width={shape.width} height={shape.height} fill="#ffffff" opacity={0.001} />;
  }
  const common = { fill: shape.fill, stroke: shape.stroke, strokeWidth: shape.stroke_width, lineJoin: "round" as const };
  if (shape.kind === "rectangle") return <Rect width={shape.width} height={shape.height} cornerRadius={5} {...common} />;
  if (shape.kind === "ellipse" || shape.kind === "circle") return <Ellipse x={shape.width / 2} y={shape.height / 2} radiusX={shape.width / 2} radiusY={shape.height / 2} {...common} />;
  return (
    <Shape
      width={shape.width}
      height={shape.height}
      {...common}
      sceneFunc={(context, canvasShape) => {
        context.beginPath();
        const outline = shapeOutline(shape);
        outline.forEach(([x, y], index) => {
          if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
        });
        context.closePath(); context.fillStrokeShape(canvasShape);
      }}
    />
  );
}

export function DiagramCanvas({
  value,
  onChange,
  onUploadImage,
  readOnly = false,
}: {
  value: DiagramDocumentInput | null | undefined;
  onChange?: (document: DiagramDocument) => void;
  onUploadImage?: (document: DiagramDocument, shapeId: string, file: File) => Promise<string>;
  readOnly?: boolean;
}) {
  const [document, setDocument] = useState<DiagramDocument>(() => normalizeDocument(value ?? EMPTY_DIAGRAM));
  const incomingDocument = useMemo(() => normalizeDocument(value ?? EMPTY_DIAGRAM), [value]);
  const incomingSignature = useMemo(() => JSON.stringify(incomingDocument), [incomingDocument]);
  const [selected, setSelected] = useState<SelectedItem>(null);
  const [selectedShapeIds, setSelectedShapeIds] = useState<string[]>([]);
  const [selectedLineIds, setSelectedLineIds] = useState<string[]>([]);
  const [selectedConnectorIds, setSelectedConnectorIds] = useState<string[]>([]);
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [lineTool, setLineTool] = useState<LineTool | null>(null);
  const [linePreview, setLinePreview] = useState<LinePreview | null>(null);
  const [snapPreview, setSnapPreview] = useState<{ x: number; y: number } | null>(null);
  const [hasCopiedShape, setHasCopiedShape] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [infographicPickerOpen, setInfographicPickerOpen] = useState(false);
  const [uploadingImageId, setUploadingImageId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [placementError, setPlacementError] = useState<string | null>(null);
  const [iconSearch, setIconSearch] = useState("");
  const [viewportWidth, setViewportWidth] = useState(CANVAS_WIDTH);
  const [readOnlyZoom, setReadOnlyZoom] = useState(1);
  const [isDraggingGeometry, setIsDraggingGeometry] = useState(false);
  const [editingShapeId, setEditingShapeId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editorPosition, setEditorPosition] = useState({ left: 8, top: 8 });
  const canvasRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const editorPanelRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const cancelTextEditRef = useRef(false);
  const transformerRef = useRef<Konva.Transformer>(null);
  const shapeRefs = useRef(new Map<string, Konva.Group>());
  const routedLineCacheRef = useRef<{ signature: string; isDraggingGeometry: boolean; paths: Map<string, number[]> } | null>(null);
  const documentRef = useRef(document);
  const dragBeforeRef = useRef<DiagramDocument | null>(null);
  const lineSegmentDragRef = useRef<{
    lineId: string;
    segmentIndex: number;
    points: number[];
    pointerStart: LinePoint;
    originalDocument: DiagramDocument;
  } | null>(null);
  const curveControlDragRef = useRef<{
    lineId: string;
    controlPoints: DiagramPoint[];
    originalDocument: DiagramDocument;
  } | null>(null);
  const undoRef = useRef<DiagramDocument[]>([]);
  const redoRef = useRef<DiagramDocument[]>([]);
  const lastIncomingSignatureRef = useRef(incomingSignature);
  const copiedItemsRef = useRef<{ shapes: DiagramShape[]; lines: DiagramLine[]; connectors: DiagramConnector[] }>({ shapes: [], lines: [], connectors: [] });
  const pasteCountRef = useRef(0);

  // The editor calls onChange as it changes, while the preview may stay
  // mounted as the server response replaces its initially empty value.
  // Reconcile incoming data so the first save appears without reopening
  // the block. Ignore equal values to preserve selection and undo state.
  useEffect(() => {
    if (lastIncomingSignatureRef.current === incomingSignature) return;
    lastIncomingSignatureRef.current = incomingSignature;
    if (JSON.stringify(documentRef.current) === JSON.stringify(incomingDocument)) return;
    documentRef.current = incomingDocument;
    setDocument(incomingDocument);
    setSelected(null);
    setSelectedShapeIds([]);
    setSelectedLineIds([]);
    setSelectedConnectorIds([]);
    undoRef.current = [];
    redoRef.current = [];
  }, [incomingDocument, incomingSignature]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setViewportWidth(Math.max(1, entry.contentRect.width));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const transformer = transformerRef.current;
    if (!transformer) return;
    const targets = selectedShapeIds.map((id) => shapeRefs.current.get(id)).filter((node): node is Konva.Group => Boolean(node));
    transformer.nodes(targets);
    transformer.getLayer()?.batchDraw();
  }, [selected, selectedShapeIds, document.shapes]);

  useLayoutEffect(() => {
    if (!editingShapeId) return;
    const positionEditor = () => {
      const canvas = canvasRef.current;
      const panel = editorPanelRef.current;
      const shape = documentRef.current.shapes.find((item) => item.id === editingShapeId);
      if (!canvas || !panel || !shape) return;
      const canvasRect = canvas.getBoundingClientRect();
      const scale = canvasRect.width / CANVAS_WIDTH;
      const panelWidth = panel.offsetWidth;
      const panelHeight = panel.offsetHeight;
      const left = Math.max(8, Math.min(window.innerWidth - panelWidth - 8, canvasRect.left + (shape.x + shape.width / 2) * scale - panelWidth / 2));
      const shapeTop = canvasRect.top + shape.y * scale;
      const below = shapeTop + (shape.height + 12) * scale;
      const top = below + panelHeight <= window.innerHeight - 8
        ? below
        : Math.max(8, shapeTop - panelHeight - 8);
      setEditorPosition({ left, top });
    };
    positionEditor();
    window.addEventListener("resize", positionEditor);
    window.addEventListener("scroll", positionEditor, true);
    return () => {
      window.removeEventListener("resize", positionEditor);
      window.removeEventListener("scroll", positionEditor, true);
    };
  }, [editingShapeId, viewportWidth, document.shapes]);

  function setLive(next: DiagramDocument, notify = true) {
    documentRef.current = next;
    setDocument(next);
    if (notify) onChange?.(next);
  }

  function commit(next: DiagramDocument) {
    undoRef.current.push(copyDocument(documentRef.current));
    if (undoRef.current.length > 60) undoRef.current.shift();
    redoRef.current = [];
    setLive(next);
  }

  function updateCanvasBackground(color: string) {
    commit({ ...documentRef.current, background_color: color });
  }

  function addShape(kind: DiagramShapeKind) {
    const current = documentRef.current;
    const shape = makeShape(kind, current.shapes.length);
    const position = findOpenPosition(current.shapes, shape.width, shape.height);
    if (!position) {
      setPlacementError("No open space is available. Move or resize an object, then try again.");
      return;
    }
    setPlacementError(null);
    const positionedShape = { ...shape, ...position };
    commit({ ...current, shapes: [...current.shapes, positionedShape] });
    setSelected({ kind: "shape", id: shape.id });
    setSelectedShapeIds([shape.id]);
    setSelectedLineIds([]);
    setSelectedConnectorIds([]);
    setLineTool(null);
  }

  function addIcon(name: DiagramIconName) {
    const current = documentRef.current;
    const shape = makeIcon(name, current.shapes.length);
    const position = findOpenPosition(current.shapes, shape.width, shape.height);
    if (!position) {
      setPlacementError("No open space is available. Move or resize an object, then try again.");
      return;
    }
    setPlacementError(null);
    const positionedShape = { ...shape, ...position };
    commit({ ...current, shapes: [...current.shapes, positionedShape] });
    setSelected({ kind: "shape", id: shape.id });
    setSelectedShapeIds([shape.id]);
    setSelectedLineIds([]);
    setSelectedConnectorIds([]);
    setLineTool(null);
    setIconPickerOpen(false);
    setIconSearch("");
  }

  function addInfographic(template: InfographicTemplate) {
    const current = documentRef.current;
    const templateHeights: Record<InfographicTemplate, number> = {
      process: 430, timeline: 360, comparison: 480, stats: 430,
      swot: 470, funnel: 470, cycle: 460, "org-chart": 470,
    };
    const top = Math.min(MAX_CANVAS_HEIGHT - templateHeights[template], canvasHeight(current) + 40);
    const added = makeInfographicTemplate(template, current.shapes.length, top);
    commit({
      ...current,
      shapes: [...current.shapes, ...added.shapes],
      connectors: [...current.connectors, ...added.connectors],
    });
    const firstShape = added.shapes[0];
    if (firstShape) {
      setSelected({ kind: "shape", id: firstShape.id });
      setSelectedShapeIds([firstShape.id]);
      setSelectedLineIds([]);
      setSelectedConnectorIds([]);
    }
    setInfographicPickerOpen(false);
  }

  async function handleImageUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !onUploadImage) return;
    const current = documentRef.current;
    setUploadError(null);
    const existing = selectedShapeIds
      .map((id) => current.shapes.find((shape) => shape.id === id))
      .find((shape) => shape?.kind === "image");
    let shape = existing;
    if (!shape) {
      const newShape = makeImageShape(current.shapes.length, 36);
      const position = findOpenPosition(current.shapes, newShape.width, newShape.height);
      if (!position) {
        setPlacementError("No open space is available. Move or resize an object, then try again.");
        return;
      }
      shape = { ...newShape, ...position };
    }
    setPlacementError(null);
    const next = existing
      ? current
      : { ...current, shapes: [...current.shapes, shape] };
    if (!existing) commit(next);
    setSelected({ kind: "shape", id: shape.id });
    setSelectedShapeIds([shape.id]);
    setSelectedLineIds([]);
    setSelectedConnectorIds([]);
    setUploadingImageId(shape.id);
    setUploadError(null);
    try {
      const imageUrl = await onUploadImage(next, shape.id, file);
      updateShape(shape.id, { image_url: imageUrl });
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "The image could not be uploaded.");
    } finally {
      setUploadingImageId(null);
    }
  }

  function copySelectedShape() {
    if (!selected) return;
    const shapeIds = new Set(selectedShapeIds);
    const lineIds = new Set(selectedLineIds);
    const connectorIds = new Set(selectedConnectorIds);
    if (selected.kind === "shape") shapeIds.add(selected.id);
    if (selected.kind === "line") lineIds.add(selected.id);
    if (selected.kind === "connector") connectorIds.add(selected.id);
    const items = documentRef.current;
    copiedItemsRef.current = structuredClone({
      shapes: items.shapes.filter((item) => shapeIds.has(item.id)),
      lines: items.lines.filter((item) => lineIds.has(item.id)),
      connectors: items.connectors.filter((item) => connectorIds.has(item.id)),
    });
    pasteCountRef.current = 0;
    setHasCopiedShape(Boolean(copiedItemsRef.current.shapes.length || copiedItemsRef.current.lines.length || copiedItemsRef.current.connectors.length));
  }

  function pasteShape() {
    const sources = copiedItemsRef.current;
    if (!sources.shapes.length && !sources.lines.length && !sources.connectors.length) return;
    pasteCountRef.current += 1;
    const offset = 24 * pasteCountRef.current;
    const xs = [...sources.shapes.flatMap((shape) => [shape.x, shape.x + shape.width]), ...sources.lines.flatMap((line) => [line.x1, line.x2])];
    const ys = [...sources.shapes.flatMap((shape) => [shape.y, shape.y + shape.height]), ...sources.lines.flatMap((line) => [line.y1, line.y2])];
    const minX = Math.min(0, ...xs); const maxX = Math.max(0, ...xs);
    const minY = Math.min(0, ...ys); const maxY = Math.max(0, ...ys);
    const dx = maxX + offset <= CANVAS_WIDTH ? offset : -minX;
    const dy = maxY + offset <= MAX_CANVAS_HEIGHT ? offset : -minY;
    const copiedGroupCounts = new Map<string, number>();
    for (const shape of sources.shapes) {
      if (shape.group_id) copiedGroupCounts.set(shape.group_id, (copiedGroupCounts.get(shape.group_id) ?? 0) + 1);
    }
    const pastedGroupIds = new Map(
      [...copiedGroupCounts]
        .filter(([, count]) => count > 1)
        .map(([groupId]) => [groupId, crypto.randomUUID()]),
    );
    const pastedShapes = sources.shapes.map((shape) => ({
      ...structuredClone(shape),
      ...(shape.group_id ? { group_id: pastedGroupIds.get(shape.group_id) ?? null } : {}),
      id: crypto.randomUUID(), x: shape.x + dx, y: shape.y + dy,
    }));
    const idMap = new Map(sources.shapes.map((shape, index) => [shape.id, pastedShapes[index]!.id]));
    const pastedLines = sources.lines.map((line) => {
      const startCopied = Boolean(line.start_shape_id && idMap.has(line.start_shape_id));
      const endCopied = Boolean(line.end_shape_id && idMap.has(line.end_shape_id));
      return { ...structuredClone(line), id: crypto.randomUUID(), x1: line.x1 + dx, y1: line.y1 + dy, x2: line.x2 + dx, y2: line.y2 + dy,
        start_shape_id: startCopied ? idMap.get(line.start_shape_id!) : null, end_shape_id: endCopied ? idMap.get(line.end_shape_id!) : null,
        ...(!startCopied ? { start_anchor_x: null, start_anchor_y: null } : {}), ...(!endCopied ? { end_anchor_x: null, end_anchor_y: null } : {}),
        ...(line.waypoints ? { waypoints: line.waypoints.map((point) => ({ x: point.x + dx, y: point.y + dy })) } : {}),
      };
    });
    const pastedConnectors = sources.connectors.map((connector) => ({ ...structuredClone(connector), id: crypto.randomUUID(), source_id: idMap.get(connector.source_id) ?? connector.source_id, target_id: idMap.get(connector.target_id) ?? connector.target_id }));
    commit({ ...documentRef.current, shapes: [...documentRef.current.shapes, ...pastedShapes], lines: [...documentRef.current.lines, ...pastedLines], connectors: [...documentRef.current.connectors, ...pastedConnectors] });
    const shapeIds = pastedShapes.map((item) => item.id); const lineIds = pastedLines.map((item) => item.id); const connectorIds = pastedConnectors.map((item) => item.id);
    setSelectedShapeIds(shapeIds); setSelectedLineIds(lineIds); setSelectedConnectorIds(connectorIds);
    const primary: SelectedItem = shapeIds.length ? { kind: "shape", id: shapeIds.at(-1)! } : lineIds.length ? { kind: "line", id: lineIds.at(-1)! } : connectorIds.length ? { kind: "connector", id: connectorIds.at(-1)! } : null;
    setSelected(primary);
  }

  function nearestSnapPoint(x: number, y: number): EndpointSnap | null {
    let nearest: EndpointSnap | null = null;
    for (const shape of documentRef.current.shapes) {
      const candidate = closestShapeAnchor(shape, x, y);
      if ((!nearest || candidate.distance < nearest.distance) && candidate.distance <= 28) nearest = candidate;
    }
    return nearest;
  }

  function endpointPatch(which: "start" | "end", x: number, y: number): Partial<DiagramLine> {
    const snap = nearestSnapPoint(x, y);
    return which === "start"
      ? { x1: snap?.x ?? x, y1: snap?.y ?? y, start_shape_id: snap?.shapeId ?? null, start_anchor_x: snap?.anchorX ?? null, start_anchor_y: snap?.anchorY ?? null }
      : { x2: snap?.x ?? x, y2: snap?.y ?? y, end_shape_id: snap?.shapeId ?? null, end_anchor_x: snap?.anchorX ?? null, end_anchor_y: snap?.anchorY ?? null };
  }

  function beginLineDraw(position: { x: number; y: number }) {
    if (!lineTool) return;
    const x = Math.max(0, Math.min(CANVAS_WIDTH, position.x));
    const y = Math.max(0, Math.min(MAX_CANVAS_HEIGHT, position.y));
    const snap = nearestSnapPoint(x, y);
    const start = snap ? { x1: snap.x, y1: snap.y, start_shape_id: snap.shapeId, start_anchor_x: snap.anchorX, start_anchor_y: snap.anchorY } : { x1: x, y1: y, start_shape_id: null, start_anchor_x: null, start_anchor_y: null };
    const route = lineTool === "curve" || lineTool === "orthogonal" || lineTool === "straight"
      ? lineTool
      : "orthogonal";
    setLinePreview({ route, ...start, x2: start.x1, y2: start.y1, end_shape_id: null, end_anchor_x: null, end_anchor_y: null });
    setSnapPreview(snap ? { x: snap.x, y: snap.y } : null);
  }

  function finishLineDraw() {
    const preview = linePreview;
    if (!lineTool || !preview) return;
    setLinePreview(null);
    setSnapPreview(null);
    if (Math.hypot(preview.x2 - preview.x1, preview.y2 - preview.y1) < 8) return;
    const line: DiagramLine = {
      id: crypto.randomUUID(), ...preview, color: "#475569", stroke_width: 2,
      arrow_start: lineTool === "start-arrow" || lineTool === "both-arrows",
      arrow_end: lineTool === "end-arrow" || lineTool === "both-arrows",
    };
    commit({ ...documentRef.current, lines: [...documentRef.current.lines, line] });
    setSelected({ kind: "line", id: line.id });
    setSelectedShapeIds([]);
    setSelectedLineIds([line.id]); setSelectedConnectorIds([]);
    setLineTool(null);
  }

  function updateLinePreview(event: { target: Konva.Node }) {
    if (!lineTool || readOnly) return;
    const position = event.target.getStage()?.getPointerPosition();
    if (!position) return;
    const x = Math.max(0, Math.min(CANVAS_WIDTH, position.x / stageScale));
    const y = Math.max(0, Math.min(MAX_CANVAS_HEIGHT, position.y / stageScale));
    const end = endpointPatch("end", x, y);
    setLinePreview((current) => current ? { ...current, ...end } : current);
    const snap = nearestSnapPoint(x, y);
    setSnapPreview(snap ? { x: snap.x, y: snap.y } : null);
  }

  function editShapeText(shape: DiagramShape) {
    if (readOnly || lineTool) return;
    cancelTextEditRef.current = false;
    setEditingText(shapeEditorValue(shape));
    setEditingShapeId(shape.id);
  }

  function finishShapeText() {
    const id = editingShapeId;
    if (id && !cancelTextEditRef.current) {
      const text = new DOMParser().parseFromString(editingText, "text/html").body.textContent?.replace(/\s+/g, " ").trim() ?? "";
      updateShape(id, { text, text_html: editingText });
    }
    cancelTextEditRef.current = false;
    setEditingShapeId(null);
  }

  function updateShape(id: string, patch: Partial<DiagramShape>) {
    const shapes = documentRef.current.shapes.map((shape) => shape.id === id ? { ...shape, ...patch } : shape);
    const updatedShape = shapes.find((shape) => shape.id === id);
    const lines = updatedShape ? syncAttachedLines(documentRef.current.lines, updatedShape) : documentRef.current.lines;
    const next = { ...documentRef.current, shapes, lines };
    commit(next);
  }

  function updateConnector(id: string, patch: Partial<DiagramConnector>) {
    const next = { ...documentRef.current, connectors: documentRef.current.connectors.map((edge) => edge.id === id ? { ...edge, ...patch } : edge) };
    commit(next);
  }

  function updateLine(id: string, patch: Partial<DiagramLine>) {
    const next = { ...documentRef.current, lines: documentRef.current.lines.map((line) => line.id === id ? { ...line, ...patch } : line) };
    commit(next);
  }

  function finishShapeTransform() {
    const updatedById = new Map<string, DiagramShape>();
    for (const id of selectedShapeIds) {
      const shape = documentRef.current.shapes.find((item) => item.id === id);
      const node = shapeRefs.current.get(id);
      if (!shape || !node) continue;
      const width = Math.max(40, Math.min(CANVAS_WIDTH, shape.width * node.scaleX()));
      const height = Math.max(40, Math.min(MAX_CANVAS_HEIGHT, shape.height * node.scaleY()));
      const nextShape = {
        ...shape,
        x: Math.max(0, Math.min(CANVAS_WIDTH - width, node.x() - width / 2)),
        y: Math.max(0, Math.min(MAX_CANVAS_HEIGHT - height, node.y() - height / 2)),
        width,
        height,
        rotation: node.rotation(),
      };
      if (node.scaleX() !== 1 || node.scaleY() !== 1 || nextShape.x !== shape.x || nextShape.y !== shape.y || nextShape.rotation !== shape.rotation) {
        updatedById.set(id, nextShape);
      }
      node.scaleX(1);
      node.scaleY(1);
    }
    if (updatedById.size === 0) return;
    const shapes = documentRef.current.shapes.map((shape) => updatedById.get(shape.id) ?? shape);
    const lines = shapes.reduce((current, shape) => updatedById.has(shape.id) ? syncAttachedLines(current, shape) : current, documentRef.current.lines);
    commit({ ...documentRef.current, shapes, lines });
  }

  function removeSelected() {
    if (!selected) return;
    const removedIds = new Set(selectedShapeIds);
    const removedLineIds = new Set(selectedLineIds);
    const removedConnectorIds = new Set(selectedConnectorIds);
    if (selected.kind === "shape") removedIds.add(selected.id);
    if (selected.kind === "line") removedLineIds.add(selected.id);
    if (selected.kind === "connector") removedConnectorIds.add(selected.id);
    if (removedIds.size) {
      const remainingShapes = documentRef.current.shapes.filter((shape) => !removedIds.has(shape.id));
      const groupCounts = new Map<string, number>();
      for (const shape of remainingShapes) {
        if (shape.group_id) groupCounts.set(shape.group_id, (groupCounts.get(shape.group_id) ?? 0) + 1);
      }
      const lines = documentRef.current.lines.map((line) => ({
        ...line,
        ...(line.start_shape_id && removedIds.has(line.start_shape_id) ? { start_shape_id: null, start_anchor_x: null, start_anchor_y: null } : {}),
        ...(line.end_shape_id && removedIds.has(line.end_shape_id) ? { end_shape_id: null, end_anchor_x: null, end_anchor_y: null } : {}),
      }));
      commit({
        ...documentRef.current,
        shapes: remainingShapes.map((shape) => shape.group_id && groupCounts.get(shape.group_id) === 1 ? { ...shape, group_id: null } : shape),
        connectors: documentRef.current.connectors.filter((edge) => !removedConnectorIds.has(edge.id) && !removedIds.has(edge.source_id) && !removedIds.has(edge.target_id)),
        lines: lines.filter((line) => !removedLineIds.has(line.id)),
      });
    } else {
      commit({ ...documentRef.current, lines: documentRef.current.lines.filter((line) => !removedLineIds.has(line.id)), connectors: documentRef.current.connectors.filter((edge) => !removedConnectorIds.has(edge.id)) });
    }
    setSelected(null);
    setSelectedShapeIds([]); setSelectedLineIds([]); setSelectedConnectorIds([]);
  }

  function moveSelectedLayer(direction: "forward" | "backward") {
    if (selected?.kind !== "shape") return;
    const shapes = [...documentRef.current.shapes];
    const index = shapes.findIndex((shape) => shape.id === selected.id);
    const target = direction === "forward" ? index + 1 : index - 1;
    if (index < 0 || target < 0 || target >= shapes.length) return;
    [shapes[index], shapes[target]] = [shapes[target]!, shapes[index]!];
    commit({ ...documentRef.current, shapes });
  }

  function undo() {
    const previous = undoRef.current.pop();
    if (!previous) return;
    redoRef.current.push(copyDocument(documentRef.current));
    setLive(previous);
  }

  function redo() {
    const next = redoRef.current.pop();
    if (!next) return;
    undoRef.current.push(copyDocument(documentRef.current));
    setLive(next);
  }

  useEffect(() => {
    if (readOnly) return;
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]")) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && selected) {
        event.preventDefault(); copySelectedShape();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v" && hasCopiedShape) {
        event.preventDefault(); pasteShape();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault(); event.shiftKey ? redo() : undo();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
        event.preventDefault(); redo();
      } else if ((event.key === "Delete" || event.key === "Backspace") && selected) {
        event.preventDefault(); removeSelected();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // Document and clipboard data are read through refs; selected is the
    // only state captured by the listener and is included below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, selected, selectedShapeIds, selectedLineIds, selectedConnectorIds, hasCopiedShape]);

  function onShapeClick(id: string, additive = false) {
    const clickedShape = documentRef.current.shapes.find((shape) => shape.id === id);
    const targetIds = clickedShape?.group_id
      ? documentRef.current.shapes.filter((shape) => shape.group_id === clickedShape.group_id).map((shape) => shape.id)
      : [id];
    if (!additive) {
      setSelectedShapeIds(targetIds);
      setSelectedLineIds([]); setSelectedConnectorIds([]);
      setSelected({ kind: "shape", id });
      return;
    }
    const removeTarget = targetIds.every((targetId) => selectedShapeIds.includes(targetId));
    const nextIds = removeTarget
      ? selectedShapeIds.filter((selectedId) => !targetIds.includes(selectedId))
      : [...selectedShapeIds, ...targetIds.filter((targetId) => !selectedShapeIds.includes(targetId))];
    setSelectedShapeIds(nextIds);
    const primaryId = !removeTarget ? id : nextIds.at(-1);
    setSelected(primaryId ? { kind: "shape", id: primaryId } : selectedLineIds.length ? { kind: "line", id: selectedLineIds.at(-1)! } : selectedConnectorIds.length ? { kind: "connector", id: selectedConnectorIds.at(-1)! } : null);
  }

  function mergeSelectedShapes() {
    if (selectedShapeIds.length < 2) return;
    const selectedIds = new Set(selectedShapeIds);
    const groupId = crypto.randomUUID();
    commit({
      ...documentRef.current,
      shapes: documentRef.current.shapes.map((shape) => selectedIds.has(shape.id) ? { ...shape, group_id: groupId } : shape),
    });
  }

  function ungroupSelectedShapes() {
    const selectedIds = new Set(selectedShapeIds);
    const selectedGroupIds = new Set(
      documentRef.current.shapes
        .filter((shape) => selectedIds.has(shape.id) && shape.group_id)
        .map((shape) => shape.group_id!),
    );
    for (const shape of documentRef.current.shapes) {
      if (shape.group_id && selectedGroupIds.has(shape.group_id)) selectedIds.add(shape.id);
    }
    if (!documentRef.current.shapes.some((shape) => selectedIds.has(shape.id) && shape.group_id)) return;
    commit({
      ...documentRef.current,
      shapes: documentRef.current.shapes.map((shape) => selectedIds.has(shape.id) ? { ...shape, group_id: null } : shape),
    });
  }

  function onLineClick(id: string, additive = false) {
    if (!additive) { setSelected({ kind: "line", id }); setSelectedShapeIds([]); setSelectedLineIds([id]); setSelectedConnectorIds([]); return; }
    const next = selectedLineIds.includes(id) ? selectedLineIds.filter((item) => item !== id) : [...selectedLineIds, id];
    setSelectedLineIds(next);
    setSelected(next.includes(id) ? { kind: "line", id } : selectedConnectorIds.length ? { kind: "connector", id: selectedConnectorIds.at(-1)! } : selectedShapeIds.length ? { kind: "shape", id: selectedShapeIds.at(-1)! } : next.length ? { kind: "line", id: next.at(-1)! } : null);
  }

  function onConnectorClick(id: string, additive = false) {
    if (!additive) { setSelected({ kind: "connector", id }); setSelectedShapeIds([]); setSelectedLineIds([]); setSelectedConnectorIds([id]); return; }
    const next = selectedConnectorIds.includes(id) ? selectedConnectorIds.filter((item) => item !== id) : [...selectedConnectorIds, id];
    setSelectedConnectorIds(next);
    setSelected(next.includes(id) ? { kind: "connector", id } : selectedLineIds.length ? { kind: "line", id: selectedLineIds.at(-1)! } : selectedShapeIds.length ? { kind: "shape", id: selectedShapeIds.at(-1)! } : next.length ? { kind: "connector", id: next.at(-1)! } : null);
  }

  function startMarquee(event: { target: Konva.Node }) {
    if (readOnly || lineTool || event.target !== event.target.getStage()) return;
    const point = event.target.getStage()?.getPointerPosition();
    if (!point) return;
    const x = point.x / stageScale; const y = point.y / stageScale;
    setMarquee({ x1: x, y1: y, x2: x, y2: y });
  }

  function updateMarquee(event: { target: Konva.Node }) {
    if (!marquee) return;
    const point = event.target.getStage()?.getPointerPosition();
    if (point) setMarquee((current) => current ? { ...current, x2: point.x / stageScale, y2: point.y / stageScale } : current);
  }

  function finishMarquee() {
    if (!marquee) return;
    const area = { x: Math.min(marquee.x1, marquee.x2), y: Math.min(marquee.y1, marquee.y2), width: Math.abs(marquee.x2 - marquee.x1), height: Math.abs(marquee.y2 - marquee.y1) };
    setMarquee(null);
    if (area.width < 3 && area.height < 3) { setSelected(null); setSelectedShapeIds([]); setSelectedLineIds([]); setSelectedConnectorIds([]); return; }
    const shapesInArea = documentRef.current.shapes.filter((shape) => {
      const points = shapeOutline(shape).map((point) => shapeLocalToWorld(shape, point));
      const xs = points.map(([x]) => x); const ys = points.map(([, y]) => y);
      return rectsIntersect({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }, area);
    });
    const selectedGroupIds = new Set(shapesInArea.flatMap((shape) => shape.group_id ? [shape.group_id] : []));
    const shapes = documentRef.current.shapes.filter((shape) => shapesInArea.includes(shape) || (shape.group_id && selectedGroupIds.has(shape.group_id)));
    const linePaths = routeLinePaths(documentRef.current.lines, documentRef.current.shapes);
    const lines = documentRef.current.lines.filter((line) =>
      polylineIntersectsRect(linePaths.get(line.id) ?? [], area),
    );
    const shapesById = new Map(documentRef.current.shapes.map((shape) => [shape.id, shape]));
    const connectors = documentRef.current.connectors.filter((edge) => {
      const source = shapesById.get(edge.source_id); const target = shapesById.get(edge.target_id);
      if (!source || !target) return false;
      const [sx, sy] = boundaryPoint(source, target); const [tx, ty] = boundaryPoint(target, source);
      return polylineIntersectsRect([sx, sy, tx, ty], area);
    });
    const shapeIds = shapes.map((item) => item.id); const lineIds = lines.map((item) => item.id); const connectorIds = connectors.map((item) => item.id);
    setSelectedShapeIds(shapeIds); setSelectedLineIds(lineIds); setSelectedConnectorIds(connectorIds);
    setSelected(shapeIds.length ? { kind: "shape", id: shapeIds.at(-1)! } : lineIds.length ? { kind: "line", id: lineIds.at(-1)! } : connectorIds.length ? { kind: "connector", id: connectorIds.at(-1)! } : null);
  }

  const selectedShape = selected?.kind === "shape" ? document.shapes.find((shape) => shape.id === selected.id) : undefined;
  const editingShape = editingShapeId ? document.shapes.find((shape) => shape.id === editingShapeId) : undefined;
  const selectedConnector = selected?.kind === "connector" ? document.connectors.find((edge) => edge.id === selected.id) : undefined;
  const selectedLine = selected?.kind === "line" ? document.lines.find((line) => line.id === selected.id) : undefined;
  const targetById = new Map(document.shapes.map((shape) => [shape.id, shape]));
  const routingSignature = useMemo(() => JSON.stringify({
    shapes: document.shapes.map(({ id, kind, x, y, width, height, rotation }) => [id, kind, x, y, width, height, rotation]),
    lines: document.lines.map((line) => [
      line.id, line.route, line.x1, line.y1, line.x2, line.y2,
      line.start_shape_id, line.start_anchor_x, line.start_anchor_y,
      line.end_shape_id, line.end_anchor_x, line.end_anchor_y, line.waypoints,
    ]),
  }), [document.lines, document.shapes]);
  const routedLinePaths = useMemo(
    () => {
      const cached = routedLineCacheRef.current;
      if (cached?.signature === routingSignature && cached.isDraggingGeometry === isDraggingGeometry) return cached.paths;
      const paths = routeLinePaths(document.lines, document.shapes, !isDraggingGeometry);
      routedLineCacheRef.current = { signature: routingSignature, isDraggingGeometry, paths };
      return paths;
    },
    [routingSignature, document.lines, document.shapes, isDraggingGeometry],
  );
  const sceneWidth = viewportWidth * (readOnly ? readOnlyZoom : 1);
  const stageScale = sceneWidth / CANVAS_WIDTH;
  const contentHeight = canvasHeight(document, routedLinePaths);
  const renderedHeight = Math.max(contentHeight, !readOnly || lineTool ? 120 : 1);

  return (
    <div className="flex flex-col gap-2">
      {!readOnly && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs font-medium text-muted-foreground">Add shape:</span>
            <label className="flex items-center gap-1 text-xs">Canvas background <input aria-label="Canvas background color" type="color" value={document.background_color} onChange={(event) => updateCanvasBackground(event.target.value)} /></label>
            {(["rectangle", "ellipse", "circle", "triangle", "diamond", "pentagon", "hexagon"] as const).map((kind) => (
              <button key={kind} type="button" onClick={() => addShape(kind)} className="rounded border border-border px-2 py-1 text-xs capitalize hover:bg-muted">
                {kind === "ellipse" ? "Oval" : kind}
              </button>
            ))}
            <button type="button" onClick={() => setIconPickerOpen(true)} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Add icon</button>
            <button type="button" onClick={() => setInfographicPickerOpen(true)} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Add infographic</button>
            {onUploadImage && <>
              <input ref={imageInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={handleImageUpload} />
              <button type="button" onClick={() => imageInputRef.current?.click()} disabled={uploadingImageId !== null} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-40">
                {uploadingImageId ? "Uploading image..." : selectedShape?.kind === "image" ? "Replace image" : "Upload image"}
              </button>
            </>}
            {([
              ["straight", "Straight line"], ["curve", "Curved line"], ["orthogonal", "Right-angle line"],
              ["start-arrow", "Start arrow"], ["end-arrow", "End arrow"], ["both-arrows", "Both arrows"],
            ] as const).map(([tool, label]) => (
              <button key={tool} type="button" onClick={() => { setLineTool((current) => current === tool ? null : tool); setSelected(null); setSelectedShapeIds([]); setSelectedLineIds([]); setSelectedConnectorIds([]); }} aria-pressed={lineTool === tool} className={`rounded border px-2 py-1 text-xs ${lineTool === tool ? "border-accent bg-accent/10 text-accent" : "border-border hover:bg-muted"}`}>
                {label}
              </button>
            ))}
            <button type="button" onClick={copySelectedShape} disabled={!selected} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Copy{selected && selectedShapeIds.length + selectedLineIds.length + selectedConnectorIds.length > 1 ? ` (${selectedShapeIds.length + selectedLineIds.length + selectedConnectorIds.length})` : ""}</button>
            <button type="button" onClick={pasteShape} disabled={!hasCopiedShape} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Paste</button>
            {selectedShapeIds.length > 1 && <button type="button" onClick={mergeSelectedShapes} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Merge</button>}
            {document.shapes.some((shape) => selectedShapeIds.includes(shape.id) && shape.group_id) && <button type="button" onClick={ungroupSelectedShapes} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Ungroup</button>}
            <button type="button" onClick={undo} disabled={!undoRef.current.length} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Undo</button>
            <button type="button" onClick={redo} disabled={!redoRef.current.length} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Redo</button>
            {selected && <button type="button" onClick={removeSelected} className="ml-auto rounded border border-border px-2 py-1 text-xs text-destructive">Delete selected</button>}
            {selectedShape && <>
              <button type="button" onClick={() => moveSelectedLayer("backward")} disabled={document.shapes[0]?.id === selectedShape.id} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Send backward</button>
              <button type="button" onClick={() => moveSelectedLayer("forward")} disabled={document.shapes.at(-1)?.id === selectedShape.id} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-40">Bring forward</button>
            </>}
          </div>
          {uploadError && <p role="alert" className="text-xs text-destructive">{uploadError}</p>}
          {placementError && <p role="alert" className="text-xs text-destructive">{placementError}</p>}
          {lineTool && <p className="text-xs text-muted-foreground">Drag on the canvas to draw. Endpoints snap to nearby shape-edge centers; drag away to detach or reposition freely.</p>}
          {selectedShape && (
            <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/40 p-2">
              {selectedShape.kind === "icon" ? <>
                <label className="flex items-center gap-1 text-xs">Icon color <input aria-label="Icon color" type="color" value={selectedShape.text_color} onChange={(event) => updateShape(selectedShape.id, { text_color: event.target.value })} /></label>
                <label className="flex items-center gap-1 text-xs">Stroke <input aria-label="Icon stroke width" type="number" min={1} max={10} value={selectedShape.stroke_width} onChange={(event) => updateShape(selectedShape.id, { stroke_width: Math.max(1, Math.min(10, Number(event.target.value) || 1)) })} className="h-7 w-14 rounded border border-border bg-background px-1" /></label>
              </> : selectedShape.kind === "image" ? <>
                <span className="text-xs text-muted-foreground">Resize or rotate the image on the canvas. Use Upload image to replace it.</span>
              </> : <>
                <button type="button" onClick={() => editShapeText(selectedShape)} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Edit text</button>
                <label className="flex items-center gap-1 text-xs">Text color <input aria-label="Shape text color" type="color" value={selectedShape.text_color} onChange={(event) => updateShape(selectedShape.id, { text_color: event.target.value })} /></label>
                <label className="flex items-center gap-1 text-xs">Font <select aria-label="Shape font family" value={selectedShape.font_family ?? "Arial, Helvetica, sans-serif"} onChange={(event) => updateShape(selectedShape.id, { font_family: event.target.value })} className="h-7 max-w-36 rounded border border-border bg-background px-1"><option value="Arial, Helvetica, sans-serif">Arial</option><option value="Georgia, serif">Georgia</option><option value="'Times New Roman', Times, serif">Times New Roman</option><option value="Verdana, Geneva, sans-serif">Verdana</option><option value="'Courier New', Courier, monospace">Courier New</option><option value="'Trebuchet MS', sans-serif">Trebuchet MS</option><option value="Impact, sans-serif">Impact</option></select></label>
                <label className="flex items-center gap-1 text-xs">Size <input aria-label="Shape font size" type="number" min={8} max={48} value={selectedShape.font_size} onChange={(event) => updateShape(selectedShape.id, { font_size: Math.max(8, Math.min(48, Number(event.target.value) || 8)) })} className="h-7 w-14 rounded border border-border bg-background px-1" /></label>
                <button type="button" aria-label="Bold shape text" aria-pressed={selectedShape.bold} onClick={() => updateShape(selectedShape.id, { bold: !selectedShape.bold })} className={`rounded border px-2 py-1 text-xs font-bold ${selectedShape.bold ? "border-accent bg-accent/10" : "border-border hover:bg-muted"}`}>B</button>
                <button type="button" aria-label="Italic shape text" aria-pressed={selectedShape.italic} onClick={() => updateShape(selectedShape.id, { italic: !selectedShape.italic })} className={`rounded border px-2 py-1 text-xs italic ${selectedShape.italic ? "border-accent bg-accent/10" : "border-border hover:bg-muted"}`}>I</button>
                <label className="flex items-center gap-1 text-xs">Align <select aria-label="Shape text alignment" value={selectedShape.text_align} onChange={(event) => updateShape(selectedShape.id, { text_align: event.target.value as DiagramShape["text_align"] })} className="h-7 rounded border border-border bg-background px-1"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></label>
                <label className="flex items-center gap-1 text-xs">Vertical <select aria-label="Shape text vertical alignment" value={selectedShape.text_vertical_align} onChange={(event) => updateShape(selectedShape.id, { text_vertical_align: event.target.value as DiagramShape["text_vertical_align"] })} className="h-7 rounded border border-border bg-background px-1"><option value="top">Top</option><option value="middle">Middle</option><option value="bottom">Bottom</option></select></label>
                <label className="flex items-center gap-1 text-xs">Fill <input aria-label="Shape fill color" type="color" value={selectedShape.fill} onChange={(event) => updateShape(selectedShape.id, { fill: event.target.value })} /></label>
                <label className="flex items-center gap-1 text-xs">Outline <input aria-label="Shape outline color" type="color" value={selectedShape.stroke} onChange={(event) => updateShape(selectedShape.id, { stroke: event.target.value })} /></label>
                <label className="flex items-center gap-1 text-xs">Width <input aria-label="Outline width" type="number" min={1} max={10} value={selectedShape.stroke_width} onChange={(event) => updateShape(selectedShape.id, { stroke_width: Math.max(1, Math.min(10, Number(event.target.value) || 1)) })} className="h-7 w-14 rounded border border-border bg-background px-1" /></label>
              </>}
              <label className="flex items-center gap-1 text-xs">Rotation <input aria-label="Shape rotation" type="number" min={-180} max={180} value={selectedShape.rotation} onChange={(event) => updateShape(selectedShape.id, { rotation: Math.max(-180, Math.min(180, Number(event.target.value) || 0)) })} className="h-7 w-16 rounded border border-border bg-background px-1" /></label>
            </div>
          )}
          {selectedShapeIds.length + selectedLineIds.length + selectedConnectorIds.length > 1 && <p className="text-xs text-muted-foreground">{selectedShapeIds.length + selectedLineIds.length + selectedConnectorIds.length} objects selected. Formatting controls apply to the active object; Copy/Paste and Delete apply to the selection.</p>}
          {selectedConnector && (
            <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/40 p-2">
              <label className="flex items-center gap-1 text-xs">Label <input aria-label="Connector label" className="h-7 w-36 rounded border border-border bg-background px-1" value={selectedConnector.label} onChange={(event) => updateConnector(selectedConnector.id, { label: event.target.value })} maxLength={120} /></label>
              <label className="flex items-center gap-1 text-xs">Line <input aria-label="Connector line color" type="color" value={selectedConnector.color} onChange={(event) => updateConnector(selectedConnector.id, { color: event.target.value })} /></label>
              <label className="flex items-center gap-1 text-xs">Width <input aria-label="Connector width" type="number" min={1} max={10} value={selectedConnector.stroke_width} onChange={(event) => updateConnector(selectedConnector.id, { stroke_width: Math.max(1, Math.min(10, Number(event.target.value) || 1)) })} className="h-7 w-14 rounded border border-border bg-background px-1" /></label>
              <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={selectedConnector.arrow} onChange={(event) => updateConnector(selectedConnector.id, { arrow: event.target.checked })} /> Arrowhead</label>
            </div>
          )}
          {selectedLine && (
            <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/40 p-2">
              <label className="flex items-center gap-1 text-xs">Type <select aria-label="Line type" value={selectedLine.route} onChange={(event) => updateLine(selectedLine.id, { route: event.target.value as DiagramLineRoute, waypoints: null })} className="h-7 rounded border border-border bg-background px-1"><option value="straight">Straight</option><option value="curve">Curve</option><option value="orthogonal">Right angle</option></select></label>
              {selectedLine.route === "orthogonal" && selectedLine.waypoints != null && <button type="button" onClick={() => updateLine(selectedLine.id, { waypoints: null })} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">Reset route</button>}
              <label className="flex items-center gap-1 text-xs">Line <input aria-label="Line color" type="color" value={selectedLine.color} onChange={(event) => updateLine(selectedLine.id, { color: event.target.value })} /></label>
              <label className="flex items-center gap-1 text-xs">Width <input aria-label="Line width" type="number" min={1} max={10} value={selectedLine.stroke_width} onChange={(event) => updateLine(selectedLine.id, { stroke_width: Math.max(1, Math.min(10, Number(event.target.value) || 1)) })} className="h-7 w-14 rounded border border-border bg-background px-1" /></label>
              <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={selectedLine.arrow_start} onChange={(event) => updateLine(selectedLine.id, { arrow_start: event.target.checked })} /> Start arrow</label>
              <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={selectedLine.arrow_end} onChange={(event) => updateLine(selectedLine.id, { arrow_end: event.target.checked })} /> End arrow</label>
              {selectedLine.route === "orthogonal" && <span className="text-xs text-muted-foreground">Drag a segment or bend handle to refine the route.</span>}
              {selectedLine.route === "curve" && <span className="text-xs text-muted-foreground">Drag a control handle to adjust the curve.</span>}
            </div>
          )}
        </>
      )}
      <div ref={viewportRef} className={readOnly ? "w-full overflow-x-auto" : "w-full"}>
      {readOnly && contentHeight > 0 && <div className="mb-1 flex items-center justify-end gap-2" aria-label="Diagram zoom controls">
        <span className="text-xs text-muted-foreground">Zoom {Math.round(readOnlyZoom * 100)}%</span>
        <button type="button" aria-label="Zoom out diagram" title="Zoom out" onClick={() => setReadOnlyZoom((zoom) => Math.max(0.5, Math.round((zoom - 0.25) * 100) / 100))} disabled={readOnlyZoom <= 0.5} className="h-7 w-7 rounded border border-border text-sm disabled:opacity-40">−</button>
        <button type="button" onClick={() => setReadOnlyZoom(1)} className="h-7 rounded border border-border px-2 text-xs">Fit</button>
        <button type="button" aria-label="Zoom in diagram" title="Zoom in" onClick={() => setReadOnlyZoom((zoom) => Math.min(2, Math.round((zoom + 0.25) * 100) / 100))} disabled={readOnlyZoom >= 2} className="h-7 w-7 rounded border border-border text-sm disabled:opacity-40">+</button>
      </div>}
      {contentHeight > 0 || lineTool || !readOnly ? <div
        role="group"
        aria-label={readOnly ? `Diagram with ${document.shapes.length} shapes, ${document.lines.length} lines, and ${document.connectors.length} attached connections` : "Diagram editor canvas"}
        ref={canvasRef}
        className={`relative w-full overflow-hidden rounded-md ${readOnly ? "" : "border border-border"}`}
        style={{ width: `${(readOnly ? readOnlyZoom : 1) * 100}%`, aspectRatio: `${CANVAS_WIDTH} / ${renderedHeight}`, backgroundColor: document.background_color }}
      >
        <Stage
          width={sceneWidth} height={sceneWidth * renderedHeight / CANVAS_WIDTH}
          scaleX={stageScale} scaleY={stageScale}
          style={{ width: "100%", height: "100%" }} listening={!readOnly}
          onMouseDown={(event) => {
            if (lineTool) {
              event.evt.preventDefault();
              const position = event.target.getStage()?.getPointerPosition();
              if (position) beginLineDraw({ x: position.x / stageScale, y: position.y / stageScale });
            } else if (event.target === event.target.getStage()) startMarquee(event);
          }}
          onMouseMove={(event) => { updateLinePreview(event); updateMarquee(event); }}
          onMouseUp={() => { finishLineDraw(); finishMarquee(); }}
          onTouchStart={(event) => {
            if (!lineTool) return;
            event.evt.preventDefault();
            const position = event.target.getStage()?.getPointerPosition();
            if (position) beginLineDraw({ x: position.x / stageScale, y: position.y / stageScale });
          }}
          onTouchMove={updateLinePreview}
          onTouchEnd={finishLineDraw}
        >
          <Layer>
            <Rect width={CANVAS_WIDTH} height={renderedHeight} fill={document.background_color} listening={false} />
            {!readOnly && Array.from({ length: Math.ceil(CANVAS_WIDTH / 50) + 1 }, (_, index) => <Line key={`v${index}`} points={[index * 50, 0, index * 50, renderedHeight]} stroke="#e2e8f0" strokeWidth={0.5} listening={false} />)}
            {!readOnly && Array.from({ length: Math.ceil(renderedHeight / 50) + 1 }, (_, index) => <Line key={`h${index}`} points={[0, index * 50, CANVAS_WIDTH, index * 50]} stroke="#e2e8f0" strokeWidth={0.5} listening={false} />)}
            {document.connectors.map((connector) => {
              const source = targetById.get(connector.source_id); const target = targetById.get(connector.target_id);
              if (!source || !target) return null;
              const [sx, sy] = boundaryPoint(source, target); const [tx, ty] = boundaryPoint(target, source);
              const selectedEdge = selectedConnectorIds.includes(connector.id);
              const midpointX = (sx + tx) / 2; const midpointY = (sy + ty) / 2;
              return (
                <Group key={connector.id} onClick={(event) => !readOnly && onConnectorClick(connector.id, isAdditiveSelection(event))} onTap={(event) => !readOnly && onConnectorClick(connector.id, isAdditiveSelection(event))}>
                  <Line points={[sx, sy, tx, ty]} stroke="transparent" strokeWidth={22} hitStrokeWidth={22} listening={!readOnly} />
                  <Arrow points={[sx, sy, tx, ty]} stroke={connector.color} fill={connector.color} strokeWidth={connector.stroke_width} pointerLength={10} pointerWidth={10} pointerAtEnding={connector.arrow} hitStrokeWidth={16} />
                  {selectedEdge && <Line points={[sx, sy, tx, ty]} stroke="#2563eb" opacity={0.45} strokeWidth={4} listening={false} />}
                  {connector.label && <Text x={midpointX - 70} y={midpointY - 18} width={140} text={connector.label} align="center" fontSize={14} fill="#334155" listening={false} />}
                </Group>
              );
            })}
            {document.shapes.map((shape) => (
              <Group
                key={shape.id} ref={(node) => { if (node) shapeRefs.current.set(shape.id, node); else shapeRefs.current.delete(shape.id); }}
                x={shape.x + shape.width / 2} y={shape.y + shape.height / 2}
                offsetX={shape.width / 2} offsetY={shape.height / 2} rotation={shape.rotation}
                draggable={!readOnly && !lineTool}
                onClick={(event) => !readOnly && onShapeClick(shape.id, isAdditiveSelection(event))} onTap={(event) => !readOnly && onShapeClick(shape.id, isAdditiveSelection(event))}
                onDblClick={() => shape.kind !== "icon" && editShapeText(shape)} onDblTap={() => shape.kind !== "icon" && editShapeText(shape)}
                onDragStart={() => { dragBeforeRef.current = copyDocument(documentRef.current); setIsDraggingGeometry(true); }}
                onDragMove={(event) => {
                  const before = dragBeforeRef.current ?? documentRef.current;
                  const movingIds = new Set(selectedShapeIds.includes(shape.id) ? selectedShapeIds : [shape.id]);
                  if (shape.group_id) {
                    for (const member of before.shapes) {
                      if (member.group_id === shape.group_id) movingIds.add(member.id);
                    }
                  }
                  const movingShapes = before.shapes.filter((item) => movingIds.has(item.id));
                  const minX = Math.min(...movingShapes.map((item) => item.x));
                  const maxX = Math.max(...movingShapes.map((item) => item.x + item.width));
                  const minY = Math.min(...movingShapes.map((item) => item.y));
                  const maxY = Math.max(...movingShapes.map((item) => item.y + item.height));
                  const original = before.shapes.find((item) => item.id === shape.id) ?? shape;
                  const desiredX = event.target.x() - (original.x + original.width / 2);
                  const desiredY = event.target.y() - (original.y + original.height / 2);
                  const dx = Math.max(-minX, Math.min(CANVAS_WIDTH - maxX, desiredX));
                  const dy = Math.max(-minY, Math.min(MAX_CANVAS_HEIGHT - maxY, desiredY));
                  const positions = new Map(movingShapes.map((item) => [item.id, { ...item, x: item.x + dx, y: item.y + dy }]));
                  const shapes = documentRef.current.shapes.map((item) => positions.get(item.id) ?? item);
                  const lines = shapes.reduce((current, item) => positions.has(item.id) ? syncAttachedLines(current, item) : current, documentRef.current.lines);
                  for (const moved of movingShapes) {
                    shapeRefs.current.get(moved.id)?.position({ x: moved.x + dx + moved.width / 2, y: moved.y + dy + moved.height / 2 });
                  }
                  event.target.position({ x: original.x + dx + original.width / 2, y: original.y + dy + original.height / 2 });
                  const next = { ...documentRef.current, shapes, lines };
                  setLive(next, false);
                }}
                onDragEnd={() => { setIsDraggingGeometry(false); if (dragBeforeRef.current) { undoRef.current.push(dragBeforeRef.current); redoRef.current = []; dragBeforeRef.current = null; onChange?.(documentRef.current); } }}
                onTransformEnd={finishShapeTransform}
              >
                <ShapeDrawing shape={shape} />
                {shape.kind !== "icon" && shape.kind !== "image" && !shape.text_html && <Text x={10} y={10} width={shape.width - 20} height={shape.height - 20} text={shape.text} align={shape.text_align} verticalAlign={shape.text_vertical_align} fontSize={shape.font_size} fontFamily={shape.font_family} fontStyle={`${shape.bold ? "bold" : ""}${shape.italic ? " italic" : ""}`.trim() || "normal"} lineHeight={1.2} fill={shape.text_color} wrap="word" listening={false} />}
              </Group>
            ))}
            {document.lines.map((line) => {
              const points = routedLinePaths.get(line.id) ?? [];
              const selectLine = (event: { evt: Event }) => { if (!readOnly) onLineClick(line.id, isAdditiveSelection(event)); };
              const finishMove = (event: { target: Konva.Node }) => {
                const boundsX = [line.x1, line.x2, ...(line.waypoints ?? []).map((point) => point.x)];
                const boundsY = [line.y1, line.y2, ...(line.waypoints ?? []).map((point) => point.y)];
                const dx = Math.max(-Math.min(...boundsX), Math.min(CANVAS_WIDTH - Math.max(...boundsX), event.target.x()));
                const dy = Math.max(-Math.min(...boundsY), Math.min(MAX_CANVAS_HEIGHT - Math.max(...boundsY), event.target.y()));
                if (dx || dy) updateLine(line.id, {
                  ...endpointPatch("start", line.x1 + dx, line.y1 + dy),
                  ...endpointPatch("end", line.x2 + dx, line.y2 + dy),
                  ...(line.waypoints ? { waypoints: line.waypoints.map((point) => ({ x: point.x + dx, y: point.y + dy })) } : {}),
                });
                event.target.position({ x: 0, y: 0 });
              };
              const handleEndpointMove = (which: "start" | "end", event: { target: Konva.Node }) => {
                const x = Math.max(0, Math.min(CANVAS_WIDTH, event.target.x()));
                const y = Math.max(0, Math.min(MAX_CANVAS_HEIGHT, event.target.y()));
                const patch = endpointPatch(which, x, y);
                const waypoints = reflowEndpointWaypoints(line, points, which, patch);
                updateLine(line.id, { ...patch, ...(waypoints !== undefined ? { waypoints } : {}) });
                setSnapPreview(null);
              };
              const previewEndpointSnap = (event: { target: Konva.Node }) => {
                const snap = nearestSnapPoint(event.target.x(), event.target.y());
                if (snap) event.target.position({ x: snap.x, y: snap.y });
                setSnapPreview(snap ? { x: snap.x, y: snap.y } : null);
              };
              const beginSegmentDrag = (segmentIndex: number, event: { target: Konva.Node }) => {
                const pointer = event.target.getStage()?.getPointerPosition();
                if (!pointer) return;
                setIsDraggingGeometry(true);
                const originalDocument = copyDocument(documentRef.current);
                dragBeforeRef.current = originalDocument;
                lineSegmentDragRef.current = {
                  lineId: line.id,
                  segmentIndex,
                  points,
                  pointerStart: { x: pointer.x / stageScale, y: pointer.y / stageScale },
                  originalDocument,
                };
              };
              const moveSegmentDrag = (event: { target: Konva.Node }) => {
                const active = lineSegmentDragRef.current;
                const pointer = event.target.getStage()?.getPointerPosition();
                if (!active || !pointer) return;
                const waypoints = moveRouteSegment(
                  active.points,
                  active.segmentIndex,
                  pointer.x / stageScale - active.pointerStart.x,
                  pointer.y / stageScale - active.pointerStart.y,
                  active.originalDocument.shapes,
                  Boolean(line.start_shape_id),
                  Boolean(line.end_shape_id),
                );
                if (waypoints) {
                  const next = {
                    ...active.originalDocument,
                    lines: active.originalDocument.lines.map((item) => item.id === active.lineId ? { ...item, waypoints } : item),
                  };
                  setLive(next, false);
                }
                event.target.position({ x: 0, y: 0 });
              };
              const finishSegmentDrag = (event: { target: Konva.Node }) => {
                event.target.position({ x: 0, y: 0 });
                setIsDraggingGeometry(false);
                const before = dragBeforeRef.current;
                if (before && JSON.stringify(before) !== JSON.stringify(documentRef.current)) {
                  undoRef.current.push(before);
                  if (undoRef.current.length > 60) undoRef.current.shift();
                  redoRef.current = [];
                  onChange?.(documentRef.current);
                }
                dragBeforeRef.current = null;
                lineSegmentDragRef.current = null;
              };
              const finishBendDrag = (bendIndex: number, event: { target: Konva.Node }) => {
                const position = constrainRouteBend(points, bendIndex, event.target.x(), event.target.y());
                if (!position) return;
                const waypoints = moveRouteBend(
                  points,
                  bendIndex,
                  position.x,
                  position.y,
                  document.shapes,
                  Boolean(line.start_shape_id),
                  Boolean(line.end_shape_id),
                );
                if (!waypoints) return;
                updateLine(line.id, {
                  waypoints,
                });
              };
              const constrainBendDrag = (bendIndex: number, event: { target: Konva.Node }) => {
                const position = constrainRouteBend(points, bendIndex, event.target.x(), event.target.y());
                if (position) event.target.position(position);
              };
              const beginCurveControlDrag = () => {
                const originalDocument = copyDocument(documentRef.current);
                const originalLine = originalDocument.lines.find((item) => item.id === line.id);
                if (!originalLine) return;
                setIsDraggingGeometry(true);
                dragBeforeRef.current = originalDocument;
                curveControlDragRef.current = {
                  lineId: line.id,
                  controlPoints: curveControlPoints(originalLine, originalDocument.shapes),
                  originalDocument,
                };
              };
              const moveCurveControl = (controlIndex: number, event: { target: Konva.Node }) => {
                const active = curveControlDragRef.current;
                if (!active) return;
                const controlPoints = active.controlPoints.map((point, index) => index === controlIndex
                  ? {
                      x: Math.max(0, Math.min(CANVAS_WIDTH, event.target.x())),
                      y: Math.max(0, Math.min(MAX_CANVAS_HEIGHT, event.target.y())),
                    }
                  : point);
                const next = {
                  ...active.originalDocument,
                  lines: active.originalDocument.lines.map((item) => item.id === active.lineId
                    ? { ...item, waypoints: controlPoints }
                    : item),
                };
                setLive(next, false);
              };
              const finishCurveControlDrag = () => {
                setIsDraggingGeometry(false);
                const before = dragBeforeRef.current;
                if (before && JSON.stringify(before) !== JSON.stringify(documentRef.current)) {
                  undoRef.current.push(before);
                  if (undoRef.current.length > 60) undoRef.current.shift();
                  redoRef.current = [];
                  onChange?.(documentRef.current);
                }
                dragBeforeRef.current = null;
                curveControlDragRef.current = null;
              };
              const commonProps = {
                points, tension: 0, stroke: line.color,
                strokeWidth: line.stroke_width, hitStrokeWidth: 16, listening: !readOnly,
                draggable: !readOnly && !lineTool, onClick: selectLine, onTap: selectLine,
                onDragEnd: finishMove,
              };
              const isSelected = selectedLineIds.includes(line.id);
              return <Group key={line.id}>
                <Line points={points} stroke="transparent" strokeWidth={24} hitStrokeWidth={24} listening={!readOnly} draggable={!readOnly && !lineTool} onClick={selectLine} onTap={selectLine} onDragEnd={finishMove} />
                {line.arrow_start || line.arrow_end
                  ? <Arrow {...commonProps} fill={line.color} pointerLength={10} pointerWidth={10} pointerAtBeginning={line.arrow_start} pointerAtEnding={line.arrow_end} />
                  : <Line {...commonProps} />}
                {isSelected && !readOnly && line.route === "orthogonal" && (() => {
                  const route = flatLinePoints(points);
                  return <>
                    {Array.from({ length: Math.max(0, route.length - 3) }, (_, segmentOffset) => {
                      const segmentIndex = segmentOffset + 1;
                      const start = route[segmentIndex]!;
                      const end = route[segmentIndex + 1]!;
                      return <Line
                        key={`segment-${segmentIndex}`}
                        points={[start.x, start.y, end.x, end.y]}
                        stroke="transparent"
                        strokeWidth={18}
                        hitStrokeWidth={18}
                        listening
                        draggable={!lineTool}
                        onClick={selectLine}
                        onTap={selectLine}
                        onDragStart={(event) => beginSegmentDrag(segmentIndex, event)}
                        onDragMove={moveSegmentDrag}
                        onDragEnd={finishSegmentDrag}
                      />;
                    })}
                    {route.slice(2, -2).map((point, bendIndex) => (
                      <Circle
                        key={`bend-${bendIndex}`}
                        x={point.x}
                        y={point.y}
                        radius={5}
                        fill="#ffffff"
                        stroke={line.color}
                        strokeWidth={2}
                        draggable={!lineTool}
                        onDragMove={(event) => constrainBendDrag(bendIndex, event)}
                        onDragEnd={(event) => finishBendDrag(bendIndex, event)}
                      />
                    ))}
                  </>;
                })()}
                {isSelected && !readOnly && line.route === "curve" && (() => {
                  const controlPoints = curveControlPoints(line, document.shapes);
                  return <>
                    <Line points={[line.x1, line.y1, controlPoints[0].x, controlPoints[0].y]} stroke="#94a3b8" strokeWidth={1} dash={[4, 4]} listening={false} />
                    <Line points={[line.x2, line.y2, controlPoints[1].x, controlPoints[1].y]} stroke="#94a3b8" strokeWidth={1} dash={[4, 4]} listening={false} />
                    {controlPoints.map((point, controlIndex) => (
                      <Circle
                        key={`curve-control-${controlIndex}`}
                        x={point.x}
                        y={point.y}
                        radius={6}
                        fill="#ffffff"
                        stroke={line.color}
                        strokeWidth={2}
                        draggable={!lineTool}
                        onDragStart={beginCurveControlDrag}
                        onDragMove={(event) => moveCurveControl(controlIndex, event)}
                        onDragEnd={finishCurveControlDrag}
                      />
                    ))}
                  </>;
                })()}
                {isSelected && !readOnly && <>
                  <Circle x={line.x1} y={line.y1} radius={6} fill="#ffffff" stroke={line.color} strokeWidth={2} draggable={!lineTool} onDragMove={previewEndpointSnap} onDragEnd={(event) => handleEndpointMove("start", event)} />
                  <Circle x={line.x2} y={line.y2} radius={6} fill="#ffffff" stroke={line.color} strokeWidth={2} draggable={!lineTool} onDragMove={previewEndpointSnap} onDragEnd={(event) => handleEndpointMove("end", event)} />
                </>}
              </Group>;
            })}
            {linePreview && lineTool && (() => {
              const points = linePoints(linePreview, document.shapes, Array.from(routedLinePaths.values()));
              const arrows = lineTool === "start-arrow" || lineTool === "end-arrow" || lineTool === "both-arrows";
              return arrows
                ? <Arrow points={points} stroke="#475569" fill="#475569" strokeWidth={2} pointerLength={10} pointerWidth={10} pointerAtBeginning={lineTool === "start-arrow" || lineTool === "both-arrows"} pointerAtEnding={lineTool === "end-arrow" || lineTool === "both-arrows"} listening={false} />
                : <Line points={points} stroke="#475569" strokeWidth={2} listening={false} />;
            })()}
            {!readOnly && snapPreview && <Circle x={snapPreview.x} y={snapPreview.y} radius={8} fill="#ffffff" stroke="#2563eb" strokeWidth={3} listening={false} />}
            {!readOnly && marquee && <Rect x={Math.min(marquee.x1, marquee.x2)} y={Math.min(marquee.y1, marquee.y2)} width={Math.abs(marquee.x2 - marquee.x1)} height={Math.abs(marquee.y2 - marquee.y1)} fill="rgba(37,99,235,0.10)" stroke="#2563eb" strokeWidth={1} dash={[5, 4]} listening={false} />}
            {!readOnly && <Transformer ref={transformerRef} rotateEnabled flipEnabled={false} keepRatio={selectedShape?.kind === "circle"} boundBoxFunc={(oldBox, newBox) => newBox.width < 40 || newBox.height < 40 || newBox.width > CANVAS_WIDTH || newBox.height > MAX_CANVAS_HEIGHT ? oldBox : newBox} />}
          </Layer>
        </Stage>
        {document.shapes.filter((shape) => shape.kind === "icon").map((shape) => {
          const Icon = ICON_COMPONENTS[shape.icon_name ?? "briefcase"];
          const iconSize = Math.min(shape.width, shape.height) * 0.72 * stageScale;
          return <div key={`icon-${shape.id}`} aria-hidden="true" className="pointer-events-none absolute flex items-center justify-center" style={{ left: shape.x * stageScale, top: shape.y * stageScale, width: shape.width * stageScale, height: shape.height * stageScale, transform: `rotate(${shape.rotation}deg)` }}>
            <Icon size={iconSize} color={shape.text_color} strokeWidth={shape.stroke_width} />
          </div>;
        })}
        {document.shapes.filter((shape) => shape.kind === "image").map((shape) => (
          <div key={`image-${shape.id}`} aria-hidden="true" className={`pointer-events-none absolute overflow-hidden rounded ${shape.image_url ? "" : "border border-dashed border-slate-400"}`} style={{ left: shape.x * stageScale, top: shape.y * stageScale, width: shape.width * stageScale, height: shape.height * stageScale, transform: `rotate(${shape.rotation}deg)` }}>
            {shape.image_url
              ? <img src={shape.image_url} alt="" draggable={false} className="h-full w-full object-contain" />
              : <div className="flex h-full items-center justify-center bg-slate-50 text-xs text-slate-500">Upload an image</div>}
          </div>
        ))}
        {document.shapes.filter((shape) => shape.text_html).map((shape) => {
          const scale = stageScale;
          const safeHtml = linkifyPlainUrls(scaleShapeHtmlFontSizes(sanitizeShapeHtml(shape.text_html!), scale));
          return <div key={`rich-${shape.id}`} aria-label={shape.text || "Shape text"} className="pointer-events-none absolute flex overflow-hidden p-1 text-sm" style={{ left: (shape.x + shape.width / 2) * scale, top: (shape.y + shape.height / 2) * scale, width: Math.max(24, (shape.width - 20) * scale), height: Math.max(24, (shape.height - 20) * scale), transform: `translate(-50%, -50%) rotate(${shape.rotation}deg)`, alignItems: shape.text_vertical_align === "top" ? "flex-start" : shape.text_vertical_align === "bottom" ? "flex-end" : "center", justifyContent: shape.text_align === "left" ? "flex-start" : shape.text_align === "right" ? "flex-end" : "center", color: shape.text_color, fontFamily: shape.font_family, fontSize: `${shape.font_size * scale}px`, fontWeight: shape.bold ? "bold" : undefined, fontStyle: shape.italic ? "italic" : undefined, textAlign: shape.text_align, lineHeight: 1.2 }}><div className={`w-full min-w-0 [overflow-wrap:anywhere] ${RICH_TEXT_CONTENT_CLASSES} ${readOnly ? "[&_a]:pointer-events-auto" : ""}`} dangerouslySetInnerHTML={{ __html: safeHtml }} /></div>;
        })}
      </div> : !readOnly && <div className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">Add a shape to start a diagram. The canvas will grow with your drawing.</div>}
      </div>
      {editingShape && createPortal(<div ref={editorPanelRef} role="dialog" aria-label="Edit shape text" className="fixed z-[10000] w-[min(760px,calc(100vw-16px))] rounded-md border border-accent bg-white p-2 shadow-2xl" style={editorPosition}>
        <RichTextEditor key={editingShape.id} defaultValue={editingText} onChange={setEditingText} placeholder="Type inside this shape…" autoFocus />
        <div className="mt-2 flex items-center justify-between gap-2">
          <p role={editingText.length > MAX_SHAPE_TEXT_HTML_LENGTH ? "alert" : "status"} className={`text-xs ${editingText.length > MAX_SHAPE_TEXT_HTML_LENGTH ? "text-destructive" : "text-muted-foreground"}`}>
            {editingText.length} / {MAX_SHAPE_TEXT_HTML_LENGTH} characters including formatting
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className="rounded border px-3 py-1 text-sm" onClick={() => { cancelTextEditRef.current = true; setEditingShapeId(null); }}>Cancel</button>
            <button type="button" disabled={editingText.length > MAX_SHAPE_TEXT_HTML_LENGTH} className="rounded bg-accent px-3 py-1 text-sm text-white disabled:cursor-not-allowed disabled:opacity-50" onClick={finishShapeText}>Save text</button>
          </div>
        </div>
      </div>, globalThis.document.body)}
      <Dialog
        open={iconPickerOpen}
        onClose={() => { setIconPickerOpen(false); setIconSearch(""); }}
        title="Add an icon"
        description="Choose an icon to add it to your diagram. You can resize, rotate, and recolor it."
        className="max-w-2xl"
      >
        <div className="flex flex-col gap-4">
          <Input
            aria-label="Search icons"
            placeholder="Search icons..."
            value={iconSearch}
            onChange={(event) => setIconSearch(event.target.value)}
          />
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
            {DIAGRAM_ICON_NAMES.filter((name) => iconLabel(name).toLowerCase().includes(iconSearch.trim().toLowerCase())).map((name) => {
              const Icon = ICON_COMPONENTS[name];
              return <button key={name} type="button" onClick={() => addIcon(name)} aria-label={`Add ${iconLabel(name)} icon`} className="flex flex-col items-center gap-2 rounded-md border border-border p-3 text-xs hover:border-accent hover:bg-muted">
                <Icon size={24} aria-hidden="true" />
                <span>{iconLabel(name)}</span>
              </button>;
            })}
          </div>
          {DIAGRAM_ICON_NAMES.every((name) => !iconLabel(name).toLowerCase().includes(iconSearch.trim().toLowerCase())) && <p className="text-sm text-muted-foreground">No icons match your search.</p>}
        </div>
      </Dialog>
      <Dialog
        open={infographicPickerOpen}
        onClose={() => setInfographicPickerOpen(false)}
        title="Add an infographic"
        description="Choose a starter layout. Each shape and connector can be edited after adding it."
        className="max-w-2xl"
      >
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            ["process", "Process flow", "A colorful, four-stage workflow with icons and guidance"],
            ["timeline", "Timeline", "Four milestone cards connected by a visual timeline"],
            ["comparison", "Comparison", "Two polished option cards with scannable feature rows"],
            ["stats", "Statistics", "A KPI dashboard with progress bars and sample metrics"],
            ["swot", "SWOT analysis", "Map strengths, weaknesses, opportunities, and threats"],
            ["funnel", "Funnel", "Illustrate stages from awareness through to action"],
            ["cycle", "Improvement cycle", "Show a repeatable plan, act, learn, and adapt loop"],
            ["org-chart", "Team org chart", "Visualize leadership, teams, and reporting relationships"],
          ] as const).map(([template, label, description]) => (
            <button key={template} type="button" onClick={() => addInfographic(template)} className="rounded-md border border-border p-4 text-left hover:border-accent hover:bg-muted">
              <span className="block text-sm font-semibold">{label}</span>
              <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{description}</span>
            </button>
          ))}
        </div>
      </Dialog>
      <ul className="sr-only" aria-label="Diagram contents">
        {document.shapes.map((shape) => <li key={shape.id}>{shape.kind === "icon" ? `${iconLabel(shape.icon_name ?? "briefcase")} icon` : shape.kind === "image" ? "Uploaded infographic image" : `${shape.kind}: ${shape.text || "no text"}`}</li>)}
        {document.connectors.map((edge) => {
          const source = targetById.get(edge.source_id)?.text || "shape";
          const target = targetById.get(edge.target_id)?.text || "shape";
          return <li key={edge.id}>{source} connects to {target}{edge.label ? `: ${edge.label}` : ""}</li>;
        })}
        {document.lines.map((line) => <li key={line.id}>Line from ({Math.round(line.x1)}, {Math.round(line.y1)}) to ({Math.round(line.x2)}, {Math.round(line.y2)})</li>)}
      </ul>
      {!readOnly && <p className="text-[11px] text-muted-foreground">Drag on empty canvas space to select objects in an area; Ctrl/⌘-click or Shift-click to add or remove objects. Merge selected shapes to move and resize them as one; Ungroup keeps the shapes separate again. Copy/Paste duplicates the selection and preserves its layout. Use Ctrl/⌘+Z to undo.</p>}
    </div>
  );
}
