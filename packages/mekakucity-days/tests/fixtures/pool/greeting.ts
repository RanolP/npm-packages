import { subject } from "./subject.js";

export const greet = (): string => `hello, ${subject()}`;

export const fetchGreeting = async (): Promise<string> => (await fetch("https://example.com/greeting")).text();

export const greetLater = (ms: number): Promise<string> =>
  new Promise((resolve) => setTimeout(() => resolve(`${greet()} at ${new Date().toISOString()}`), ms));
