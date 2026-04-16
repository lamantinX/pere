import type { DirectionDescriptor } from "./contracts.js";

export const supportedDirections: DirectionDescriptor[] = [
  {
    source: "wildberries",
    target: "ozon",
    status: "ready"
  },
  {
    source: "ozon",
    target: "wildberries",
    status: "planned"
  }
];
