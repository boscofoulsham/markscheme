# Checkout tax

- Every destination is taxed at the rate finance has put in rates.json for its country code.
- Digital and physical goods can have different rates.
- There is no default rate: an order for a country or kind that rates.json does not cover must be held
  for finance, not charged.
- Delivery is taxed at the physical-goods rate.
