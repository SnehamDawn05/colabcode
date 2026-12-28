import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { PrismaClient } from "@colab-code/db";

const authSecret = process.env.AUTH_SECRET || process.env.BETTER_AUTH_SECRET;
if (
  process.env.NEXT_PHASE !== "phase-production-build" &&
  (!authSecret || authSecret.length < 32)
) {
  throw new Error(
    "AUTH_SECRET (or BETTER_AUTH_SECRET) must be set and at least 32 characters long."
  );
}

const prisma = new PrismaClient();

export const auth = betterAuth({
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
  secret: authSecret,
  baseURL:
    process.env.BETTER_AUTH_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:3000",
  trustedOrigins: [
    process.env.BETTER_AUTH_URL,
    process.env.NEXT_PUBLIC_API_URL,
    "https://colab-code-web.onrender.com",
    "https://colabcode-web.onrender.com",
    "http://localhost:3000",
  ].filter(Boolean) as string[],
  basePath: "/api/auth",
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
  },
  socialProviders: {
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          },
        }
      : {}),
  },
  plugins: [],
  emailVerification: {
    sendVerificationEmail: async (data) => {
      console.log(`Verification email sent to ${data.user.email}`);
      console.log(`Verification URL: ${data.url}`);
    },
  },
});

export type Session = typeof auth.$Infer.Session;
