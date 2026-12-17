import { z } from 'zod';
import { osTypeSchema, type OsType } from './snapshot.js';

export const REGISTRATION_PASSWORD_MIN_LENGTH = 12;
export const ACCOUNT_PASSWORD_MAX_LENGTH = 128;

export interface RegistrationRequest {
  email: string;
  password: string;
  deviceName?: string;
  osType?: OsType;
}

export interface AuthValidationError {
  error: 'invalid_request';
  message: string;
}

export const registeredDeviceSchema = z.object({
  deviceId: z.uuidv4(), deviceName: z.string(), osType: osTypeSchema,
  lastSeenAt: z.iso.datetime(), revokedAt: z.iso.datetime().nullable(),
});

export type RegisteredDevice = z.infer<typeof registeredDeviceSchema>;

export const deviceRevocationSchema = z.strictObject({
  deviceId: z.uuidv4().toLowerCase(),
  password: z.string().min(1).max(ACCOUNT_PASSWORD_MAX_LENGTH),
});

export type DeviceRevocation = z.infer<typeof deviceRevocationSchema>;
