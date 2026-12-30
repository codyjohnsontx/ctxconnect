-- CreateTable
CREATE TABLE "AiBriefTrace" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "requestedByUserId" TEXT,
    "aiInsightId" TEXT,
    "source" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "turns" INTEGER NOT NULL,
    "toolCalls" JSONB NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiBriefTrace_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AiBriefTrace_aiInsightId_key" ON "AiBriefTrace"("aiInsightId");

-- CreateIndex
CREATE INDEX "AiBriefTrace_conversationId_createdAt_idx" ON "AiBriefTrace"("conversationId", "createdAt");

-- AddForeignKey
ALTER TABLE "AiBriefTrace" ADD CONSTRAINT "AiBriefTrace_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiBriefTrace" ADD CONSTRAINT "AiBriefTrace_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiBriefTrace" ADD CONSTRAINT "AiBriefTrace_aiInsightId_fkey" FOREIGN KEY ("aiInsightId") REFERENCES "ConversationAiInsight"("id") ON DELETE SET NULL ON UPDATE CASCADE;

