import { SubmitButton, TextField } from "./forms";

export const MIN_NEW_PASSWORD_LENGTH = 6;
export const NEW_PASSWORD_HINT = `Use at least ${MIN_NEW_PASSWORD_LENGTH} characters.`;

export interface ChangePasswordFormProps {
  changed?: boolean;
  error?: string;
  errors?: {
    currentPassword?: string;
    newPassword?: string;
    confirmation?: string;
  };
}

export function ChangePasswordForm({
  changed,
  error,
  errors = {},
}: ChangePasswordFormProps) {
  const status = changed ? "Password changed." : error;
  return (
    <section
      aria-labelledby="change-password-heading"
      class="rounded-xl border border-neutral-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900"
    >
      <h2
        id="change-password-heading"
        class="mb-4 text-lg font-semibold text-neutral-900 dark:text-neutral-100"
      >
        Change password
      </h2>
      {status && (
        <p
          tabIndex={-1}
          autofocus
          class={
            changed
              ? "mb-4 text-sm text-neutral-900 dark:text-neutral-100"
              : "mb-4 text-sm text-red-600 dark:text-red-400"
          }
        >
          {status}
        </p>
      )}
      <form method="post" action="/auth" class="max-w-2xl space-y-4">
        <TextField
          id="current-password"
          name="current_password"
          label="Current password"
          type="password"
          autocomplete="current-password"
          error={errors.currentPassword}
          autofocus={errors.currentPassword != null}
        />
        <TextField
          id="new-password"
          name="new_password"
          label="New password"
          type="password"
          autocomplete="new-password"
          required
          minLength={MIN_NEW_PASSWORD_LENGTH}
          hint={NEW_PASSWORD_HINT}
          error={errors.newPassword}
          autofocus={
            errors.currentPassword == null && errors.newPassword != null
          }
        />
        <TextField
          id="confirm-new-password"
          name="new_password_confirm"
          label="Confirm new password"
          type="password"
          autocomplete="new-password"
          required
          error={errors.confirmation}
          autofocus={
            errors.currentPassword == null &&
            errors.newPassword == null &&
            errors.confirmation != null
          }
        />
        <SubmitButton>Change password</SubmitButton>
        <p class="text-sm text-neutral-600 dark:text-neutral-400">
          Existing sign-ins and authorized apps stay active.
        </p>
      </form>
    </section>
  );
}
