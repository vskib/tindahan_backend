import { createClient } from '@supabase/supabase-js';
import { AppError } from './errors.js';

/** Real Supabase-backed dependencies. The service role key never leaves this server process. */
export function createSupabaseDeps(config) {
  const admin = createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const auth = {
    // Asks Supabase Auth to validate the access token (handles signature, expiry and revocation).
    async verifyToken(token) {
      const { data, error } = await admin.auth.getUser(token);
      // Supabase being unreachable or busy says nothing about the session, so it must not sign the user out.
      if (error && (!error.status || error.status === 429 || error.status >= 500) && error.name !== 'AuthSessionMissingError') {
        throw new AppError(503, 'AUTH_UNAVAILABLE', 'We cannot check your sign-in right now. Wait a minute, then try again.');
      }
      if (error || !data?.user) return null;
      return { id: data.user.id };
    },
    async createUser({ email, password, full_name }) {
      const { data, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { full_name },
      });
      if (error) {
        if (error.code === 'email_exists' || error.code === 'user_already_exists') {
          throw new AppError(409, 'EMAIL_TAKEN', 'This email already has an account. Use a different email.');
        }
        if (error.code === 'weak_password') {
          throw new AppError(400, 'WEAK_PASSWORD', 'That password is too weak. Use a longer, less common password.');
        }
        const e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. Wait a minute, then try again.');
        e.cause = error;
        throw e;
      }
      return data.user.id;
    },
    async deleteUser(id) {
      const { error } = await admin.auth.admin.deleteUser(id);
      if (error) throw error;
    },
    async setBanned(id, banned) {
      const { error } = await admin.auth.admin.updateUserById(id, { ban_duration: banned ? '876000h' : 'none' });
      if (error) throw error;
    },
    async setPassword(id, password) {
      const { error } = await admin.auth.admin.updateUserById(id, { password });
      if (error?.code === 'weak_password') throw new AppError(400, 'WEAK_PASSWORD', 'That password is too weak. Use a longer, less common password.');
      if (error) throw error;
    },
    /** The new address works at once; the old one can no longer sign in or receive reset links. */
    async setEmail(id, email) {
      const { error } = await admin.auth.admin.updateUserById(id, { email, email_confirm: true });
      if (!error) return;
      // Supabase reports an address that is already used only as a general failure here, so look for it.
      const { data } = await admin.auth.admin.listUsers({ perPage: 1000 });
      if (data?.users?.some((user) => user.id !== id && user.email?.toLowerCase() === email.toLowerCase())) {
        throw new AppError(409, 'EMAIL_TAKEN', 'This email already has an account. Use a different email.');
      }
      throw error;
    },
    /** A single-use token the browser exchanges for a normal session of this user. No email is sent. */
    async createLoginToken(email) {
      const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email });
      if (error) throw error;
      return data.properties.hashed_token;
    },
    async getEmail(id) {
      const { data } = await admin.auth.admin.getUserById(id);
      return data?.user?.email ?? null;
    },
  };
  return { db: admin, auth };
}
