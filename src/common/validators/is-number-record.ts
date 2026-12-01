import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * A plain object whose values are all finite numbers, e.g. grading
 * thresholds `{ "Grade 1": 0.5 }` or sample measurements `{ "<id>": 12.5 }`.
 * Caps the key count and key length so a request can't smuggle an unbounded
 * blob into a JSON column.
 */
export function IsNumberRecord(
  opts: { maxKeys?: number; maxKeyLength?: number } = {},
  validationOptions?: ValidationOptions,
) {
  const maxKeys = opts.maxKeys ?? 50;
  const maxKeyLength = opts.maxKeyLength ?? 100;
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isNumberRecord',
      target: object.constructor,
      propertyName,
      options: {
        message: `${propertyName} must be an object of at most ${maxKeys} named numbers`,
        ...validationOptions,
      },
      validator: {
        validate(value: unknown) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return false;
          }
          const entries = Object.entries(value);
          if (entries.length > maxKeys) return false;
          return entries.every(
            ([key, v]) =>
              key.length > 0 &&
              key.length <= maxKeyLength &&
              typeof v === 'number' &&
              Number.isFinite(v),
          );
        },
      },
    });
  };
}
