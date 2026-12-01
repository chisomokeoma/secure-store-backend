import { IsNumber, IsOptional, IsPositive, IsString } from 'class-validator';

// The seller lists a whole receipt at a price per unit (FLOW-06, decision
// D-9); the listing lapses after TRADE_LISTING_TTL_DAYS.
export class CreateTradeDto {
  @IsString()
  receiptId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  pricePerUnit!: number;

  // 2FA fields — see CreateWithdrawalDto for semantics.
  @IsOptional()
  @IsString()
  pin?: string;

  @IsOptional()
  @IsString()
  otp?: string;
}

export class SettleTradeDto {
  @IsString()
  buyerId!: string;
}

export class TradeListingDto {
  id!: string;
  reference!: string;
  receiptNumber!: string;
  commodityName!: string;
  quantity!: number;
  pricePerUnit!: number;
  totalPrice!: number;
  seller!: string;
  status!: string;
  createdAt!: Date;
}

export class PaginationMetaDto {
  total!: number;
  page!: number;
  limit!: number;
  totalPages!: number;
}

export class PaginatedTradeResponseDto {
  data!: TradeListingDto[];
  meta!: PaginationMetaDto;
}

export class TradeResponseDto {
  id!: string;
  reference!: string;
  status!: string;
  quantity?: number;
  pricePerUnit?: number;
  totalPrice?: number;
  listedReceipt?: string;
}
