#!/usr/bin/env node
import { defaultRoutePrices, renderPriceTable } from "@clockgrove/assetgrove/dist/prices.js";

const prices = defaultRoutePrices();
console.log(process.argv.includes("--json") ? JSON.stringify(prices) : renderPriceTable(prices));
