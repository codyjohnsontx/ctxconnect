import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: string;
      department: string | null;
      isDemo: boolean;
      // Names one demo sign-in; null for a real account.
      visitId?: string | null;
      // Milliseconds, stamped when this session was minted. Null for sessions
      // that predate the claim; the resolver treats those as unverifiable.
      signedInAt: number | null;
    } & DefaultSession["user"];
  }

  interface User {
    role: string;
    department: string | null;
    // Read from the database clock at the start of `authorize`, before any
    // password or bot check runs, so it records when authentication began.
    signedInAt: number;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id?: string;
    role?: string;
    department?: string | null;
    isDemo?: boolean;
    visitId?: string;
    signedInAt?: number;
  }
}
