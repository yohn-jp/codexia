import { type BrandMarkVariants, brandMarkStyle } from './brand.css';

const PIXELS = { small: 28, large: 40 } as const;

/** Decorative: the product name beside it is the accessible text. */
export function BrandMark({ size = 'small' }: BrandMarkVariants) {
  return <img className={brandMarkStyle({ size })} src="/favicon.svg" alt="" width={PIXELS[size]} height={PIXELS[size]} />;
}
