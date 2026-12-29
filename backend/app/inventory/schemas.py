from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator, model_validator

from app.common.given_reason import OptionalReason


class PurchaseOrderItemCreate(BaseModel):
    item_id: UUID
    quantity: Decimal = Field(gt=0, le=1_000_000)
    unit_price: Decimal | None = Field(default=None, ge=0, le=10_000_000, decimal_places=2)

    @field_validator("quantity")
    @classmethod
    def _whole_units(cls, value: Decimal) -> Decimal:
        # A supplier delivers whole tablets, vials and packs, as in an indent.
        if value != value.to_integral_value():
            raise ValueError("Enter a whole number.")
        return value


class PurchaseOrderCreate(BaseModel):
    supplier_id: UUID
    expected_date: date | None = None
    items: list[PurchaseOrderItemCreate] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_items(self):
        ids = [item.item_id for item in self.items]
        if len(ids) != len(set(ids)):
            raise ValueError("purchase order items must be unique")
        return self


class PurchaseOrderTransition(BaseModel):
    target_status: Literal["approved", "sent", "cancelled"]


class PurchaseOrderItemOut(BaseModel):
    id: UUID
    item_id: UUID
    item_name: str
    quantity: Decimal
    received_quantity: Decimal
    unit_price: Decimal | None


class PurchaseOrderOut(BaseModel):
    id: UUID
    po_number: str
    supplier_id: UUID
    supplier_name: str
    status: str
    approved_by: UUID | None
    expected_date: date | None
    created_at: datetime
    updated_at: datetime
    #: Who raised it, so the screen can withhold Approve from that person.
    created_by: UUID | None = None
    created_by_name: str | None = None
    items: list[PurchaseOrderItemOut]


class PurchaseOrderListOut(BaseModel):
    items: list[PurchaseOrderOut]
    page: int
    page_size: int
    total: int


class StockTransferItemCreate(BaseModel):
    item_id: UUID
    batch_id: UUID
    quantity: Decimal = Field(gt=0)


class StockTransferCreate(BaseModel):
    from_location_id: UUID
    to_location_id: UUID
    items: list[StockTransferItemCreate] = Field(min_length=1)

    @model_validator(mode="after")
    def valid_transfer(self):
        if self.from_location_id == self.to_location_id:
            raise ValueError("source and destination locations must differ")
        batches = [item.batch_id for item in self.items]
        if len(batches) != len(set(batches)):
            raise ValueError("a batch may appear only once in a transfer")
        return self


class StockTransferAction(BaseModel):
    reason: OptionalReason = Field(default=None, max_length=500)


class StockTransferItemOut(BaseModel):
    id: UUID
    item_id: UUID
    item_name: str
    batch_id: UUID
    batch_number: str
    quantity: Decimal


class StockTransferOut(BaseModel):
    id: UUID
    from_location_id: UUID
    from_location_name: str
    to_location_id: UUID
    to_location_name: str
    status: str
    created_by: UUID
    created_at: datetime
    updated_at: datetime
    items: list[StockTransferItemOut]


class StockTransferListOut(BaseModel):
    items: list[StockTransferOut]
    page: int
    page_size: int
    total: int


InventoryForm = Literal[
    "tablet",
    "capsule",
    "injection",
    "syrup",
    "ointment",
    "fluid",
    "reagent",
    "consumable",
    "film",
    "implant",
    "blood_component",
]


class InventoryItemMetadataUpdate(BaseModel):
    generic_name: str | None = Field(default=None, max_length=250)
    strength: str | None = Field(default=None, max_length=50)
    ingredient_code: str | None = Field(default=None, max_length=50)
    form: InventoryForm | None = None
    is_controlled_drug: bool | None = None
    reorder_level: Decimal | None = Field(default=None, ge=0)
    is_active: bool | None = None


class InventoryItemOut(BaseModel):
    id: UUID
    name: str
    generic_name: str | None = None
    strength: str | None = None
    form: str | None = None
    item_type: str | None = None
    ingredient_code: str | None = None
    is_controlled_drug: bool
    reorder_level: Decimal
    is_active: bool
    updated_at: datetime
