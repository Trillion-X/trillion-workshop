// StatementHeader — statement + optional subtitle. Container + Text only. It offers no line above the statement: what
// such a line would say belongs in the statement or the subtitle.

import React from 'react';
import { Container } from '../container';
import { Text } from '../text';

export interface StatementHeaderProps {
  statement: string;
  subtitle?: string;
}

export function StatementHeader({ statement, subtitle }: StatementHeaderProps) {
  return (
    <Container layout="vertical" gap="xs" padding="none">
      <Text variant="heading-xl" leading="tight">
        {statement}
      </Text>
      {subtitle ? (
        <Text variant="body" color="muted">
          {subtitle}
        </Text>
      ) : null}
    </Container>
  );
}
