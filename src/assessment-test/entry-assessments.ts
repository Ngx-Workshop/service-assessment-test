import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { localMode } from './assessment-auth.guard';
import type { AssessmentTestDocument } from './schemas/assessment-test.schemas';

interface Section {
  _id: string;
  sectionTitle: string;
  entryAssessmentId?: string;
}

// Public document metadata only. Never forward learner credentials.
export async function entrySections(definitions: AssessmentTestDocument[]) {
  const sections = new Map<string, Section>();
  if (!definitions.some((d) => d.isEntryAssessment)) return sections;
  const base =
    process.env.DOCKER_NET_NAME_DOCUMENT ||
    (localMode() ? 'http://127.0.0.1:3007' : 'http://document:3007');
  try {
    const response = await fetch(
      base.replace(/\/$/, '') + '/navigation/sections',
      { signal: AbortSignal.timeout(3500), redirect: 'error' }
    );
    if (!response.ok) throw new Error();
    const data = (await response.json()) as {
      sections: Record<string, Section>;
    };
    for (const section of Object.values(data.sections))
      sections.set(section._id, section);
    return sections;
  } catch {
    throw new ServiceUnavailableException(
      'Cannot verify section links. Please retry.'
    );
  }
}

export async function assertUnlinked(test: AssessmentTestDocument) {
  const sections = await entrySections([test]);
  if (sections.get(test.subject)?.entryAssessmentId === String(test._id)) {
    throw new ConflictException(
      'Choose a replacement entry assessment in Document Editor first.'
    );
  }
}

// Keep historical attempts readable. Only the linked entry test can start.
export async function learnerDefinitions(
  definitions: AssessmentTestDocument[],
  attempts: { assessmentTestId: string }[]
) {
  const sections = await entrySections(definitions);
  const attempted = new Set(attempts.map((t) => t.assessmentTestId));
  return definitions.filter((d) => {
    if (!d.isEntryAssessment) return true;
    const section = sections.get(d.subject);
    if (section) d.sectionTitle = section.sectionTitle;
    return (
      section?.entryAssessmentId === String(d._id) ||
      attempted.has(String(d._id))
    );
  });
}
