// Chart time ranges live in @teremu/shared (shared/src/range.ts) so the
// demo engine pins the Pulse card with the same window. Re-exported here
// for the app's imports.
export {
  addDays,
  axisTicks,
  bucketFirstDay,
  bucketIndex,
  daysBetween,
  DEFAULT_RANGE,
  docDay,
  PAID_RANGES,
  RANGE_KEY,
  RANGES,
  rangeWindow,
  weekStartOf,
  windowDays,
  type Bucket,
  type Range,
  type RangeWindow,
  type WeekStart,
} from '@teremu/shared'
