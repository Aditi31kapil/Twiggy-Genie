export type DietType = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

export interface UserProfile {
  id: number;
  email: string;
  displayName: string;
  role: 'user' | 'admin';
  isAdmin: boolean;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: DietType;
  allergens: string[];
  defaultBudget: number;
  budgetIncludesGst: boolean;
}

export interface CartItemView {
  dishId: string;
  name: string;
  baseName: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  listedAllergens: string[];
  unitPriceInr: number;
  quantity: number;
  lineTotalInr: number;
  prepMinutes: number;
  acknowledgedWarnings?: string[];
}

export interface CartView {
  restaurantId: string | null;
  restaurantName: string | null;
  city: string;
  version: number;
  cartHash: string;
  items: CartItemView[];
  subtotalPaise: number;
  gstRate: number;
  gstPaise: number;
  deliveryFeePaise?: number;
  grandTotalPaise: number;
  subtotalInr: number;
  gstInr: number;
  deliveryFeeInr?: number;
  grandTotalInr: number;
  highValueThresholdInr?: number;
  etaMinutes: number;
  requiresHighValueConfirm: boolean;
  formatted: {
    subtotal: string;
    gst: string;
    deliveryFee?: string;
    grandTotal: string;
  };
}

export interface PreviewView {
  confirmationId: string;
  restaurantId: string;
  restaurantName: string;
  items: CartItemView[];
  subtotalPaise: number;
  gstRate: number;
  gstPaise: number;
  grandTotalPaise: number;
  etaMinutes: number;
  address: string;
  requiresHighValueConfirm: boolean;
  awaitingHighValueConfirm?: boolean;
  deliveryFeeInr?: number;
  highValueThresholdInr?: number;
  expiresAt: string;
  expired: boolean;
  used: boolean;
  invalidated: boolean;
  invalidatedReason?: string | null;
  cartChanged: boolean;
  gstChanged: boolean;
  canConfirm: boolean;
  formatted: {
    subtotal: string;
    gst: string;
    deliveryFee?: string;
    grandTotal: string;
  };
}

export interface OrderView {
  orderId: string;
  restaurantId: string;
  restaurantName: string;
  status: 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
  progressPct: number;
  elapsedSec: number;
  canCancel: boolean;
  subtotalPaise: number;
  gstRate: number;
  gstPaise: number;
  totalPaise: number;
  etaMinutes: number;
  address: string;
  placedAt: string;
  cancelledAt: string | null;
  formatted: {
    subtotal: string;
    gst: string;
    grandTotal: string;
  };
  items: Array<{
    dishId: string;
    name: string;
    baseName: string;
    quantity: number;
    unitPriceInr: number;
    acknowledgedWarnings?: string[];
  }>;
}

export interface ToolTraceItem {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  resultSummary: string;
  ok: boolean;
  errorCode?: string;
  latencyMs: number;
  rankingDebug?: Array<{
    dishId: string;
    name: string;
    bm25Norm: number;
    ratingNorm: number;
    finalScore: number;
  }>;
}

export interface ChatMessageView {
  id: string | number;
  role: 'user' | 'assistant';
  content: string;
  toolTrace: ToolTraceItem[];
  previewConfirmationId?: string | null;
  orderId?: string | null;
}

export interface SessionConstraintsView {
  maxPriceInr: number | null;
  maxEtaMin: number | null;
  cuisine: string | null;
  spice: 'mild' | 'medium' | 'spicy' | null;
  extraExcludeAllergens: string[];
  tightenDiet: Exclude<DietType, 'nonveg'> | null;
}

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'] as const;
export const CANONICAL_ALLERGENS = [
  'dairy',
  'gluten',
  'soy',
  'peanut',
  'tree_nut',
  'egg',
  'shellfish',
] as const;

export interface GroupOrderItemView {
  id: number;
  guestId: number;
  guestName: string;
  restaurantId: string;
  restaurantName: string;
  dishId: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  listedAllergens: string[];
  unitPriceInr: number;
  quantity: number;
  lineTotalInr: number;
  prepMinutes: number;
  conflictReason: string | null;
}

export interface GroupOrderGuestView {
  id: number;
  guestName: string;
  isHost?: boolean;
  diet: DietType;
  allergens: string[];
  subtotalInr: number;
  itemCount: number;
  items: GroupOrderItemView[];
}

export interface GroupOrderRestaurantGroupView {
  restaurantId: string;
  restaurantName: string;
  subtotalInr: number;
  gstInr: number;
  deliveryFeeInr: number;
  grandTotalInr: number;
  etaMinutes: number;
  items: GroupOrderItemView[];
  formatted: {
    subtotal: string;
    gst: string;
    deliveryFee: string;
    grandTotal: string;
  };
}

export interface GroupOrderView {
  id: string;
  name: string;
  city: string;
  restaurantId: string | null;
  restaurantName: string | null;
  restaurantCount: number;
  restaurantGroups: GroupOrderRestaurantGroupView[];
  status: 'OPEN' | 'PLACED' | 'CANCELLED';
  orderId: string | null;
  orderIds: string[];
  guests: GroupOrderGuestView[];
  items: GroupOrderItemView[];
  subtotalPaise: number;
  gstRate: number;
  gstPaise: number;
  deliveryFeePaise: number;
  grandTotalPaise: number;
  subtotalInr: number;
  gstInr: number;
  deliveryFeeInr: number;
  grandTotalInr: number;
  highValueThresholdInr: number;
  requiresHighValueConfirm: boolean;
  etaMinutes: number;
  hasConflicts: boolean;
  formatted: {
    subtotal: string;
    gst: string;
    deliveryFee: string;
    grandTotal: string;
  };
  createdAt: string;
  updatedAt: string;
}

