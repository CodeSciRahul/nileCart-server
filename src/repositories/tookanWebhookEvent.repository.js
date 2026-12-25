import TookanWebhookEvent from "../models/TookanWebhookEvent.js";

export { TookanWebhookEvent };

export const findOne = (filter) => TookanWebhookEvent.findOne(filter);
export const create = (data) => TookanWebhookEvent.create(data);
export const findByIdAndUpdate = (id, update, options) =>
  TookanWebhookEvent.findByIdAndUpdate(id, update, options);
