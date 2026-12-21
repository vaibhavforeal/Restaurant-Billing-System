export interface BarReport {
  openTabs: number;
  pendingServings: number;
  unpaidBills: number;
  sales: Array<{
    productId: string; name: string; profile: string; sold: number; credited: number;
    grossPaise: number; creditPaise: number; basePaise: number; taxPaise: number;
  }>;
  stock?: Array<{
    id: string; name: string; unit: string; sold: number; waste: number; returned: number;
    expected: number; counted: number | null; variance: number; differences: number;
    countedAt: number | null; needsCount: number;
  }>;
}
