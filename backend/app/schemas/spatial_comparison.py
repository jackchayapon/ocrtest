from typing import Literal
from uuid import UUID

from pydantic import Field, model_validator

from app.schemas.contracts import ROI, InputModel


class SpatialReference(InputModel):
    id: str = Field(min_length=1, max_length=100)
    roi: ROI | None
    text: str = Field(max_length=10000)


class SpatialOverride(InputModel):
    box_id: str = Field(max_length=100)
    reference_id: str | None


class SpatialLink(InputModel):
    """Evaluation Contract v2: detected boxes scored together against consecutive GT lines.
    The basis (geometry / confirmed proposal / manual) is decided by the server, never sent."""
    box_ids: list[str] = Field(min_length=1, max_length=128)
    reference_ids: list[str] = Field(min_length=1, max_length=128)


class SpatialComparison(InputModel):
    run_id: UUID
    references: list[SpatialReference] = Field(min_length=1, max_length=128)
    overrides: list[SpatialOverride] = Field(default_factory=list, max_length=128)
    confirmed_gt: bool = False
    text_only: bool = False
    # 1 = the frozen v1 contract (default, unchanged); 2 = links with a recorded basis.
    contract_version: Literal[1, 2] = 1
    # None = no decision sent: the server applies the geometry-certain links. A list (even an empty
    # one) is the complete set of links to score.
    links: list[SpatialLink] | None = Field(default=None, max_length=128)
    # v2: boxes a person has decided are not part of any GT line (a rejected proposal). Scored as
    # extra, exactly like an unlinked box; recorded so the decision is visible and reviewable.
    extra_box_ids: list[str] = Field(default_factory=list, max_length=128)

    @model_validator(mode="after")
    def bounded_unique(self):
        if len({r.id for r in self.references}) != len(self.references):
            raise ValueError("Duplicate reference IDs")
        if len({r.box_id for r in self.overrides}) != len(self.overrides):
            raise ValueError("Duplicate box overrides")
        if sum(len(r.text) for r in self.references) > 32768:
            raise ValueError("Reference text exceeds 32768 characters")
        if self.contract_version == 1 and self.links is not None:
            raise ValueError("Links belong to evaluation contract v2")
        if self.contract_version == 1 and self.extra_box_ids:
            raise ValueError("Declared extra boxes belong to evaluation contract v2")
        if len(set(self.extra_box_ids)) != len(self.extra_box_ids):
            raise ValueError("Duplicate declared extra boxes")
        if self.contract_version == 2 and self.overrides:
            raise ValueError("Evaluation contract v2 uses links, not overrides")
        return self
