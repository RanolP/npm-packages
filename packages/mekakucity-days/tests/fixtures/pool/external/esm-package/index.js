// An ES module package that default-imports another of its files, as zod does.
import message from "./message.js";
export const read = () => message();
