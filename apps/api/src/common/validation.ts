import { applyDecorators } from '@nestjs/common';
import { Matches, MaxLength, MinLength, type ValidationArguments } from 'class-validator';

export const IsCountry = () => Matches(/^[A-Z]{2}$/, { message: 'Use a two-letter country code, e.g. DE' });
/** documentRef becomes "Document ref": people read these messages in forms. */
const words = (a: ValidationArguments) => (a.property.charAt(0).toUpperCase() + a.property.slice(1)).replace(/(?<=.)[A-Z]/g, (c) => ` ${c.toLowerCase()}`);
export const Text = (min: number, max: number) => applyDecorators(
  MinLength(min, { message: (a) => `${words(a)} needs at least ${min} characters` }), MaxLength(max, { message: (a) => `${words(a)} can have at most ${max} characters` }),
);
