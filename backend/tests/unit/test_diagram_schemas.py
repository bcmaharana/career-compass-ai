from __future__ import annotations

from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.api.v1.diagram_schemas import DiagramDataPayload
from app.api.v1.interview_prep.schemas import ArticleColumnPayload

pytestmark = pytest.mark.unit


def test_diagram_accepts_shapes_and_attached_arrow() -> None:
    source_id, target_id = uuid4(), uuid4()
    diagram = DiagramDataPayload.model_validate(
        {
            "version": 1,
            "shapes": [
                {
                    "id": str(source_id),
                    "kind": "rectangle",
                    "x": 40,
                    "y": 60,
                    "width": 180,
                    "height": 80,
                },
                {
                    "id": str(target_id),
                    "kind": "diamond",
                    "x": 400,
                    "y": 60,
                    "width": 150,
                    "height": 100,
                },
            ],
            "connectors": [
                {"id": str(uuid4()), "source_id": str(source_id), "target_id": str(target_id)}
            ],
        }
    )

    assert len(diagram.shapes) == 2
    assert diagram.connectors[0].arrow is True
    assert diagram.background_color == "#ffffff"


def test_diagram_background_color_is_validated_and_serialized() -> None:
    diagram = DiagramDataPayload.model_validate({"background_color": "#a1B2c3"})

    assert diagram.background_color == "#a1B2c3"
    assert diagram.model_dump(mode="json")["background_color"] == "#a1B2c3"

    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate({"background_color": "red"})

def test_diagram_line_routes_default_and_validate() -> None:
    line = {"id": str(uuid4()), "x1": 10, "y1": 20, "x2": 100, "y2": 120}
    for route in ("straight", "curve", "orthogonal"):
        diagram = DiagramDataPayload.model_validate({"lines": [{**line, "route": route}]})
        assert diagram.lines[0].route == route

    legacy_diagram = DiagramDataPayload.model_validate({"lines": [line]})
    assert legacy_diagram.lines[0].route == "orthogonal"

    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate({"lines": [{**line, "route": "diagonal"}]})


def test_diagram_line_accepts_bounded_manual_waypoints() -> None:
    line = DiagramDataPayload.model_validate(
        {
            "lines": [
                {
                    "id": str(uuid4()),
                    "x1": 10,
                    "y1": 20,
                    "x2": 100,
                    "y2": 120,
                    "waypoints": [{"x": 40, "y": 20}, {"x": 40, "y": 100}],
                }
            ]
        }
    )

    assert [(point.x, point.y) for point in line.lines[0].waypoints or []] == [(40, 20), (40, 100)]

    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate(
            {
                "lines": [
                    {
                        "id": str(uuid4()),
                        "x1": 10,
                        "y1": 20,
                        "x2": 100,
                        "y2": 120,
                        "waypoints": [{"x": 1601, "y": 20}],
                    }
                ]
            }
        )


def test_diagram_accepts_thin_decorative_shapes() -> None:
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(uuid4()),
                    "kind": "rectangle",
                    "x": 40,
                    "y": 60,
                    "width": 12,
                    "height": 5,
                }
            ]
        }
    )

    assert diagram.shapes[0].width == 12
    assert diagram.shapes[0].height == 5


def test_diagram_accepts_catalog_icon_shapes() -> None:
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(uuid4()),
                    "kind": "icon",
                    "icon_name": "briefcase",
                    "x": 40,
                    "y": 60,
                    "width": 88,
                    "height": 88,
                }
            ]
        }
    )

    assert diagram.shapes[0].kind == "icon"
    assert diagram.shapes[0].icon_name == "briefcase"


def test_diagram_accepts_expanded_icons_and_uploaded_image_shapes() -> None:
    icon_id, image_id = uuid4(), uuid4()
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(icon_id),
                    "kind": "icon",
                    "icon_name": "brain",
                    "x": 40,
                    "y": 60,
                    "width": 88,
                    "height": 88,
                },
                {
                    "id": str(image_id),
                    "kind": "image",
                    "x": 180,
                    "y": 60,
                    "width": 220,
                    "height": 150,
                    "image_key": "interview-topics/private/diagram.png",
                    "image_url": "https://images.example.com/diagram.png",
                },
            ]
        }
    )

    assert diagram.shapes[0].icon_name == "brain"
    assert diagram.shapes[1].kind == "image"
    assert diagram.shapes[1].image_url == "https://images.example.com/diagram.png"
    assert "image_key" not in diagram.model_dump(mode="json")["shapes"][1]


def test_diagram_accepts_grouped_shapes() -> None:
    group_id = uuid4()
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(uuid4()),
                    "group_id": str(group_id),
                    "kind": "rectangle",
                    "x": 40,
                    "y": 60,
                    "width": 180,
                    "height": 80,
                },
                {
                    "id": str(uuid4()),
                    "group_id": str(group_id),
                    "kind": "icon",
                    "icon_name": "briefcase",
                    "x": 240,
                    "y": 60,
                    "width": 88,
                    "height": 88,
                },
            ]
        }
    )

    assert all(shape.group_id == group_id for shape in diagram.shapes)


def test_diagram_accepts_more_than_100_shapes() -> None:
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(uuid4()),
                    "kind": "rectangle",
                    "x": 40,
                    "y": 60,
                    "width": 180,
                    "height": 80,
                }
                for _ in range(106)
            ]
        }
    )

    assert len(diagram.shapes) == 106


@pytest.mark.parametrize(
    "shape",
    [
        {"kind": "icon"},
        {"kind": "icon", "icon_name": "not-in-the-catalog"},
        {"kind": "rectangle", "icon_name": "briefcase"},
    ],
)
def test_diagram_rejects_invalid_icon_shapes(shape: dict[str, str]) -> None:
    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate(
            {
                "shapes": [
                    {
                        "id": str(uuid4()),
                        "x": 40,
                        "y": 60,
                        "width": 88,
                        "height": 88,
                        **shape,
                    }
                ]
            }
        )


def test_diagram_accepts_shapes_larger_than_default_resize_limits() -> None:
    diagram = DiagramDataPayload.model_validate(
        {
            "shapes": [
                {
                    "id": str(uuid4()),
                    "kind": "rectangle",
                    "x": 0,
                    "y": 0,
                    "width": 800,
                    "height": 600,
                }
            ]
        }
    )

    assert diagram.shapes[0].width == 800
    assert diagram.shapes[0].height == 600


def test_diagram_rejects_connector_to_missing_shape() -> None:
    with pytest.raises(ValidationError, match="reference shapes"):
        DiagramDataPayload.model_validate(
            {
                "shapes": [
                    {
                        "id": str(uuid4()),
                        "kind": "ellipse",
                        "x": 50,
                        "y": 50,
                        "width": 100,
                        "height": 80,
                    }
                ],
                "connectors": [
                    {"id": str(uuid4()), "source_id": str(uuid4()), "target_id": str(uuid4())}
                ],
            }
        )


def test_diagram_rejects_non_hex_colors_and_unknown_fields() -> None:
    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate(
            {
                "shapes": [
                    {
                        "id": str(uuid4()),
                        "kind": "rectangle",
                        "x": 10,
                        "y": 20,
                        "width": 100,
                        "height": 80,
                        "fill": "url(https://example.test)",
                    }
                ]
            }
        )
    with pytest.raises(ValidationError):
        DiagramDataPayload.model_validate({"shapes": [], "connectors": [], "raw_svg": "<script/>"})


def test_article_diagram_column_requires_structured_diagram_data() -> None:
    common = {"id": str(uuid4()), "label": "Diagram", "type": "diagram"}
    with pytest.raises(ValidationError, match="require diagram_data"):
        ArticleColumnPayload.model_validate(common)

    column = ArticleColumnPayload.model_validate(
        {**common, "diagram_data": {"version": 1, "shapes": [], "connectors": []}}
    )
    assert column.diagram_data is not None


def test_non_diagram_article_column_rejects_diagram_payload() -> None:
    with pytest.raises(ValidationError, match="other block types"):
        ArticleColumnPayload.model_validate(
            {
                "id": str(uuid4()),
                "label": "Text",
                "type": "rich_text",
                "html": "<p>ok</p>",
                "diagram_data": {"version": 1, "shapes": [], "connectors": []},
            }
        )
