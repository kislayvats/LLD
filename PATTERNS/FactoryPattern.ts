type DiscountType = "flat" | "percent";
interface DiscountStrategy {
  apply(price: number): number;
}
class FlatDiscount implements DiscountStrategy {
  constructor(private readonly per: number) {}
  apply(price: number): number {
    return Math.max(0, price - this.per);
  }
}

class PercentDiscount implements DiscountStrategy {
  constructor(private readonly per: number) {}
  apply(price: number): number {
    return Math.max(0, price * (1 - this.per / 100));
  }
}

class Discountfactory {
  create(type: DiscountType, amount: number) {
    switch (type) {
      case "flat":
        return new FlatDiscount(amount);
      case "percent":
        return new PercentDiscount(amount);
    }
  }
}

class Cart {
  constructor(private readonly discount: DiscountStrategy) {}

  total(price: number) {
    return this.discount.apply(price);
  }
}

const factory = new Discountfactory();
const flat = factory.create("flat", 50);

const totalCost = new Cart(flat).total(500);
