import { Prisma } from '../generated/prisma/client.js';

// The library default rounds arithmetic to 20 significant digits. An 18-decimal token balance above 99 units needs
// more, and numeric(38,18) holds up to 38. 78 digits also covers any 256-bit chain integer.
Prisma.Decimal.set({ precision: 78 });
