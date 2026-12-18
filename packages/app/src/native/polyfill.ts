/** @noble needs crypto.getRandomValues; Hermes may not have it, expo-crypto does (secure RNG). Imported first. */
import { getRandomValues } from 'expo-crypto'

const g = globalThis as { crypto?: { getRandomValues?: unknown } }
if (!g.crypto) g.crypto = {}
if (typeof g.crypto.getRandomValues !== 'function') g.crypto.getRandomValues = getRandomValues
