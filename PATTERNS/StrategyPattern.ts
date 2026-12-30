interface DiscountStrategy {
  apply(amount: number): number;
}

class FlatDiscount implements DiscountStrategy {
  constructor(private readonly off: number) {}
  apply(price: number): number {
    return Math.max(0, price - this.off);
  }
}

class PercentDiscount implements DiscountStrategy {
  constructor(private readonly per: number) {}
  apply(price: number): number {
    return Math.max(0, price * (1 - this.per / 100));
  }
}

class Cart {
  constructor(private readonly discount: DiscountStrategy) {}
  total(price: number) {
    return this.discount.apply(price);
  }
}

const finalPrice = new Cart(new PercentDiscount(10)).total(500);
console.log(finalPrice);
