"""Validated, serializable data for article and showcase diagrams."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

HexColor = str
_COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"
DiagramIconName = Literal[
    "activity",
    "award",
    "badge-check",
    "bar-chart-3",
    "book-open",
    "brain",
    "briefcase",
    "building-2",
    "calendar-days",
    "chart-pie",
    "check",
    "circle-dollar-sign",
    "circle-help",
    "clipboard-check",
    "clock-3",
    "cloud",
    "code-2",
    "compass",
    "cpu",
    "database",
    "factory",
    "file-check-2",
    "file-text",
    "flag",
    "flask-conical",
    "gauge",
    "git-branch",
    "globe-2",
    "graduation-cap",
    "handshake",
    "heart",
    "home",
    "info",
    "layers",
    "layers-2",
    "leaf",
    "lightbulb",
    "link",
    "lock-keyhole",
    "map-pin",
    "megaphone",
    "message-circle",
    "microscope",
    "network",
    "package-check",
    "puzzle",
    "rocket",
    "scale",
    "search",
    "server",
    "shield-check",
    "sparkles",
    "star",
    "target",
    "timer",
    "trending-up",
    "trophy",
    "user-round",
    "users-round",
    "workflow",
    "wrench",
    "zap",
]


class DiagramShapePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    group_id: UUID | None = None
    kind: Literal[
        "rectangle",
        "ellipse",
        "circle",
        "triangle",
        "diamond",
        "pentagon",
        "hexagon",
        "icon",
        "image",
    ]
    icon_name: DiagramIconName | None = None
    image_key: str | None = Field(default=None, exclude=True, max_length=512)
    image_url: str | None = Field(default=None, max_length=2048)
    x: float = Field(ge=0, le=1600)
    y: float = Field(ge=0, le=10000)
    width: float = Field(ge=1, le=1600)
    height: float = Field(ge=1, le=10000)
    rotation: float = Field(default=0, ge=-180, le=180)
    text: str = Field(default="", max_length=180)
    text_html: str | None = Field(default=None, max_length=4000)
    font_size: int = Field(default=16, ge=8, le=48)
    font_family: str = Field(default="Arial, Helvetica, sans-serif", max_length=200)
    text_color: HexColor = Field(default="#0f172a", pattern=_COLOR_PATTERN)
    bold: bool = False
    italic: bool = False
    text_align: Literal["left", "center", "right"] = "center"
    text_vertical_align: Literal["top", "middle", "bottom"] = "middle"
    fill: HexColor = Field(default="#ffffff", pattern=_COLOR_PATTERN)
    stroke: HexColor = Field(default="#334155", pattern=_COLOR_PATTERN)
    stroke_width: float = Field(default=2, ge=1, le=10)

    @model_validator(mode="after")
    def validate_icon_name(self) -> DiagramShapePayload:
        if (self.kind == "icon") != (self.icon_name is not None):
            raise ValueError("Icon shapes require icon_name; other shapes cannot include it.")
        return self

    @field_validator("text_html")
    @classmethod
    def sanitize_text_html(cls, value: str | None) -> str | None:
        if value is None:
            return None
        from app.core.rich_text import sanitize_rich_text

        return sanitize_rich_text(value)


class DiagramConnectorPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    source_id: UUID
    target_id: UUID
    color: HexColor = Field(default="#475569", pattern=_COLOR_PATTERN)
    stroke_width: float = Field(default=2, ge=1, le=10)
    arrow: bool = True
    label: str = Field(default="", max_length=120)


class DiagramPointPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    x: float = Field(ge=0, le=1600)
    y: float = Field(ge=0, le=10000)


class DiagramLinePayload(BaseModel):
    """A drawn line with optional route points and shape-attached endpoints."""

    model_config = ConfigDict(extra="forbid")

    id: UUID
    route: Literal["straight", "curve", "orthogonal"] = "orthogonal"
    x1: float = Field(ge=0, le=1600)
    y1: float = Field(ge=0, le=10000)
    x2: float = Field(ge=0, le=1600)
    y2: float = Field(ge=0, le=10000)
    color: HexColor = Field(default="#475569", pattern=_COLOR_PATTERN)
    stroke_width: float = Field(default=2, ge=1, le=10)
    arrow_start: bool = False
    arrow_end: bool = False
    start_shape_id: UUID | None = None
    start_anchor_x: float | None = Field(default=None, ge=-1, le=1)
    start_anchor_y: float | None = Field(default=None, ge=-1, le=1)
    end_shape_id: UUID | None = None
    end_anchor_x: float | None = Field(default=None, ge=-1, le=1)
    end_anchor_y: float | None = Field(default=None, ge=-1, le=1)
    waypoints: list[DiagramPointPayload] | None = Field(default=None, max_length=100)

    @model_validator(mode="after")
    def validate_anchors(self) -> DiagramLinePayload:
        for shape_id, anchor_x, anchor_y in (
            (self.start_shape_id, self.start_anchor_x, self.start_anchor_y),
            (self.end_shape_id, self.end_anchor_x, self.end_anchor_y),
        ):
            if (shape_id is None) != (anchor_x is None or anchor_y is None):
                raise ValueError("A snapped line endpoint requires its shape ID and both anchor coordinates.")
        return self


class DiagramDataPayload(BaseModel):
    """Versioned application-owned scene data; never raw SVG/HTML."""

    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = 1
    background_color: HexColor = Field(default="#ffffff", pattern=_COLOR_PATTERN)
    shapes: list[DiagramShapePayload] = Field(default_factory=list, max_length=200)
    connectors: list[DiagramConnectorPayload] = Field(default_factory=list, max_length=150)
    lines: list[DiagramLinePayload] = Field(default_factory=list, max_length=150)

    @model_validator(mode="after")
    def validate_references(self) -> DiagramDataPayload:
        shape_ids = [shape.id for shape in self.shapes]
        connector_ids = [connector.id for connector in self.connectors]
        line_ids = [line.id for line in self.lines]
        if len(set(shape_ids)) != len(shape_ids):
            raise ValueError("Diagram shape IDs must be unique.")
        if len(set(connector_ids)) != len(connector_ids):
            raise ValueError("Diagram connector IDs must be unique.")
        if len(set(line_ids)) != len(line_ids):
            raise ValueError("Diagram line IDs must be unique.")
        known = set(shape_ids)
        for line in self.lines:
            for shape_id in (line.start_shape_id, line.end_shape_id):
                if shape_id is not None and shape_id not in known:
                    raise ValueError("Snapped line endpoints must reference shapes in the same diagram.")
        for connector in self.connectors:
            if connector.source_id == connector.target_id:
                raise ValueError("A diagram connector must connect two different shapes.")
            if connector.source_id not in known or connector.target_id not in known:
                raise ValueError("Diagram connectors must reference shapes in the same diagram.")
        return self
