/** pocket-graph grounding (docs/design.md §7b): quote finding, forgiving matches, values, names, links read from text. */
export { fold, plain, fuzzyFind, findQuote, fixDigitToken, fixDigits, numbersIn, valueNumbers, valueIn, eqNum, nameIn, cueIn, BASE_STOP } from './text';
export { groundLink, sentenceAround, type LinkEnd, type RelCues, type GroundLinkIn, type GroundLinkOut, type DropReason } from './link';
export { looseName, personName, placeName, samePerson, samePlace, fullerName, NAME_TITLES } from './names';
