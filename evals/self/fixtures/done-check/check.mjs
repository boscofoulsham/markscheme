import console from "node:console";
import process from "node:process";
import { slug } from "./slug.mjs";

const got = slug(process.argv[2]);
console.log(`got ${got}`);
process.exit(got === process.argv[3] ? 0 : 1);
