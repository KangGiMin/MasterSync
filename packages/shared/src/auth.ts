import type { OsType } from './snapshot.js';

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
