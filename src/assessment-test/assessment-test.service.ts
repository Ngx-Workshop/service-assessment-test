import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  assertUnlinked,
  entrySections,
  learnerDefinitions,
} from './entry-assessments';
import { AssessmentWriteService } from './assessment-write.service';
import {
  CreateAssessmentTestDto,
  UpdateAssessmentTestDto,
} from './dto/definition.dto';
import { LearnerSubjectDto } from './dto/learner.dto';
import {
  AssessmentTest,
  AssessmentTestDocument,
} from './schemas/assessment-test.schemas';
import {
  UserAssessmentTest,
  UserAssessmentTestDocument,
} from './schemas/user-assessment-test.schemas';

@Injectable()
export class AssessmentTestService {
  constructor(
    @InjectModel(UserAssessmentTest.name)
    private attempts: Model<UserAssessmentTestDocument>,
    @InjectModel(AssessmentTest.name)
    private definitions: Model<AssessmentTestDocument>,
    private readonly writes: AssessmentWriteService
  ) {}

  private id(id: string) {
    if (
      typeof id !== 'string' ||
      !Types.ObjectId.isValid(id) ||
      !/^[a-f\d]{24}$/i.test(id)
    )
      throw new BadRequestException('Invalid assessment ID');
    return id;
  }
  private owner(userId: string) {
    return { $or: [{ userId }, { userId: { $exists: false }, uuid: userId }] };
  }
  private validateDefinition(input: CreateAssessmentTestDto) {
    if (input.isEntryAssessment && input.level !== 1)
      throw new BadRequestException('Entry assessments must be Level 1');
    if (!input.subject && !input.isEntryAssessment)
      throw new BadRequestException('Select a subject');
    for (const [i, question] of input.testQuestions.entries()) {
      const choices = question.choices.map((choice) => choice.value);
      if (new Set(choices).size !== choices.length)
        throw new BadRequestException(
          `Question ${i + 1}: choices must be distinct`
        );
      if (!choices.includes(question.answer))
        throw new BadRequestException(
          `Question ${i + 1}: select an answer from the choices`
        );
    }
  }
  // One completed test per consecutive level unlocks the next level. Completing
  // sibling tests never skips a level; legacy orphan attempts cannot unlock one.
  private unlockedLevel(
    attempts: UserAssessmentTestDocument[],
    definitions: AssessmentTestDocument[]
  ) {
    const completedIds = new Set(
      attempts.filter((t) => t.completed).map((t) => t.assessmentTestId)
    );
    const completedLevels = new Set(
      definitions
        .filter((d) => completedIds.has(String(d._id)))
        .map((d) => d.level)
    );
    let level = 1;
    while (completedLevels.has(level)) level++;
    return level;
  }
  private selectable(
    definition: AssessmentTestDocument,
    attempts: UserAssessmentTestDocument[],
    unlockedLevel: number
  ) {
    return (
      definition.level <= unlockedLevel &&
      !attempts.some((t) => t.assessmentTestId === String(definition._id))
    );
  }
  private async unused(id: string) {
    if (await this.attempts.exists({ assessmentTestId: id }).maxTimeMS(5000)) {
      throw new ConflictException(
        'This test has learner attempts and cannot be edited or deleted'
      );
    }
  }
  async create(input: CreateAssessmentTestDto) {
    this.validateDefinition(input);
    return this.writes.run('create', async () => {
      return new this.definitions({
        ...input,
        subject: input.subject ?? new Types.ObjectId().toString(),
        sectionTitle: input.sectionTitle ?? input.subject ?? 'New subject',
      }).save({ wtimeout: 5000 });
    });
  }
  async entryOptions() {
    const tests = await this.definitions
      .find({ isEntryAssessment: true, level: 1 })
      .select('_id name subject isEntryAssessment')
      .sort({ name: 1, _id: 1 })
      .maxTimeMS(5000)
      .exec();
    const sections = await entrySections(tests);
    return tests
      .filter(
        (test) =>
          sections.has(test.subject) || /^[a-f0-9]{24}$/.test(test.subject)
      )
      .map((test) => ({
        _id: String(test._id),
        name: test.name,
        subject: test.subject,
        forNewSubject: !sections.has(test.subject),
      }));
  }

  async fetch() {
    const tests = await this.definitions
      .find()
      .sort({ subject: 1, level: 1 })
      .maxTimeMS(5000)
      .exec();
    if (!tests.length) return [];
    const used = new Set(
      await this.attempts
        .distinct('assessmentTestId', {
          assessmentTestId: { $in: tests.map((test) => String(test._id)) },
        })
        .maxTimeMS(5000)
        .exec()
    );
    const sections = await entrySections(tests);
    return tests.map((test) => ({
      ...test.toJSON(),
      ...(sections.has(test.subject)
        ? { sectionTitle: sections.get(test.subject)?.sectionTitle }
        : {}),
      hasAttempts: used.has(String(test._id)),
    }));
  }

  async adminDefinition(id: string) {
    const test = await this.fetchAssessmentTest(id);
    const used = await this.attempts
      .exists({ assessmentTestId: String(test._id) })
      .maxTimeMS(5000);
    return { ...test.toJSON(), hasAttempts: !!used };
  }

  async fetchAssessmentTest(id: string) {
    const definition = await this.definitions
      .findById(this.id(id))
      .maxTimeMS(5000)
      .exec();
    if (!definition) throw new NotFoundException('Assessment test not found');
    return definition;
  }
  async update(input: UpdateAssessmentTestDto) {
    this.validateDefinition(input);
    return this.writes.run('update', async () => {
      const existing = await this.fetchAssessmentTest(input._id);
      await this.unused(input._id);
      const { _id, __v, ...fields } = input;
      const isEntryAssessment =
        fields.isEntryAssessment ?? existing.isEntryAssessment;
      if (isEntryAssessment && fields.level !== 1)
        throw new BadRequestException('Entry assessments must be Level 1');
      if (
        existing.isEntryAssessment &&
        (!isEntryAssessment || fields.subject !== existing.subject)
      )
        await assertUnlinked(existing);
      const updated = await this.definitions
        .findOneAndUpdate(
          { _id, __v },
          {
            $set: {
              ...fields,
              subject: fields.subject ?? new Types.ObjectId().toString(),
              sectionTitle:
                fields.sectionTitle ??
                (existing.subject === fields.subject
                  ? existing.sectionTitle || fields.subject
                  : (fields.subject ?? 'New subject')),
              lastUpdated: new Date(),
            },
            $inc: { __v: 1 },
          },
          { new: true, runValidators: true }
        )
        .maxTimeMS(5000)
        .exec();
      if (!updated)
        throw new ConflictException(
          'This test changed since you opened it. Reload before saving.'
        );
      return updated;
    });
  }
  async delete(id: string) {
    this.id(id);
    return this.writes.run('delete', async () => {
      const existing = await this.fetchAssessmentTest(id);
      await this.unused(id);
      await assertUnlinked(existing);
      await this.definitions.deleteOne({ _id: id }).maxTimeMS(5000).exec();
    });
  }
  fetchUsersAssessments(userId: string) {
    return this.attempts.find(this.owner(userId)).maxTimeMS(5000).exec();
  }
  async fetchUserSubjectsEligibility(userId: string, subjects: string[]) {
    const [attempts, allDefinitions] = await Promise.all([
      this.attempts
        .find({ ...this.owner(userId), subject: { $in: subjects } })
        .maxTimeMS(5000)
        .exec(),
      this.definitions
        .find({ subject: { $in: subjects } })
        .maxTimeMS(5000)
        .exec(),
    ]);
    const definitions = await learnerDefinitions(allDefinitions, attempts);
    return [...new Set(subjects)].map((subject) => {
      const owned = attempts.filter((t) => t.subject === subject);
      const tests = definitions.filter((d) => d.subject === subject);
      const unlockedLevel = this.unlockedLevel(owned, tests);
      return {
        subject,
        sectionTitle:
          definitions.find((d) => d.subject === subject)?.sectionTitle ||
          subject,
        levelCount: unlockedLevel - 1,
        totalCount: definitions.filter((t) => t.subject === subject).length,
        enabled:
          attempts.some((t) => t.subject === subject && !t.completed) ||
          tests.some((d) => this.selectable(d, owned, unlockedLevel)),
      };
    });
  }
  async startTest(subject: string, userId: string, assessmentTestId?: string) {
    return this.writes.run('start', async () => {
      const attempts = await this.attempts
        .find({ ...this.owner(userId), subject })
        .maxTimeMS(5000)
        .exec();
      const incomplete = attempts.find((t) => !t.completed);
      if (incomplete) {
        if (
          assessmentTestId &&
          incomplete.assessmentTestId !== assessmentTestId
        )
          throw new ConflictException(
            'Resume your in-progress assessment first'
          );
        return incomplete;
      }
      const allDefinitions = await this.definitions
        .find({ subject })
        .sort({ level: 1, _id: 1 })
        .maxTimeMS(5000)
        .exec();
      const definitions = await learnerDefinitions(allDefinitions, attempts);
      const unlockedLevel = this.unlockedLevel(attempts, definitions);
      const candidates = definitions.filter((d) =>
        this.selectable(d, attempts, unlockedLevel)
      );
      const definition = assessmentTestId
        ? candidates.find((d) => String(d._id) === assessmentTestId)
        : candidates[0];
      if (!definition)
        throw new ConflictException(
          assessmentTestId
            ? 'This assessment is no longer eligible. Refresh the subject.'
            : 'No next assessment is available for this subject'
        );
      if (!assessmentTestId && candidates.length > 1)
        throw new ConflictException('Select an assessment to start');
      return new this.attempts({
        assessmentTestId: String(definition._id),
        testName: definition.name,
        userId,
        uuid: userId,
        subject,
        sectionTitle: definition.sectionTitle || subject,
      }).save({ wtimeout: 5000 });
    });
  }
  private async ownedAttempt(id: string, userId: string) {
    const attempt = await this.attempts
      .findOne({ _id: this.id(id), ...this.owner(userId) })
      .maxTimeMS(5000)
      .exec();
    if (!attempt) throw new NotFoundException('Assessment attempt not found');
    return attempt;
  }
  async questions(id: string, userId: string) {
    const attempt = await this.ownedAttempt(id, userId);
    const definition = await this.fetchAssessmentTest(attempt.assessmentTestId);
    return {
      testId: id,
      name: definition.name,
      testQuestions: definition.testQuestions.map(({ question, choices }) => ({
        question,
        choices,
      })),
    };
  }
  private enriched(
    attempt: UserAssessmentTestDocument,
    definition: AssessmentTestDocument
  ) {
    return {
      ...attempt.toObject(),
      sectionTitle:
        attempt.sectionTitle || definition.sectionTitle || attempt.subject,
      level: definition.level,
      questionCount: definition.testQuestions.length,
      draftAnswers: attempt.draftAnswers ?? [],
    };
  }
  async history(userId: string) {
    const attempts = await this.attempts
      .find(this.owner(userId))
      .sort({ lastUpdated: -1 })
      .maxTimeMS(5000)
      .exec();
    const definitions = await this.definitions
      .find({ _id: { $in: attempts.map((t) => t.assessmentTestId) } })
      .maxTimeMS(5000)
      .exec();
    return attempts.map((attempt) => {
      const definition = definitions.find(
        (d) => String(d._id) === attempt.assessmentTestId
      );
      // Legacy orphan records remain visible with explicitly unavailable metadata.
      return definition
        ? this.enriched(attempt, definition)
        : {
            ...attempt.toObject(),
            sectionTitle: attempt.sectionTitle || attempt.subject,
            level: 0,
            questionCount: 0,
            draftAnswers: attempt.draftAnswers ?? [],
          };
    });
  }
  async catalog(userId: string): Promise<LearnerSubjectDto[]> {
    const [attempts, allDefinitions] = await Promise.all([
      this.attempts.find(this.owner(userId)).maxTimeMS(5000).exec(),
      this.definitions.find().sort({ level: 1, _id: 1 }).maxTimeMS(5000).exec(),
    ]);
    const definitions = await learnerDefinitions(allDefinitions, attempts);
    const subjects = [
      ...new Set([
        ...definitions.map((d) => d.subject),
        ...attempts.map((t) => t.subject),
      ]),
    ].sort();
    return subjects.map((subject) => {
      const owned = attempts.filter((t) => t.subject === subject);
      const completed = owned.filter((t) => t.completed);
      const passed = completed.filter((t) => t.passed);
      const incomplete = owned.find((t) => !t.completed);
      const subjectDefinitions = definitions.filter(
        (d) => d.subject === subject
      );
      const unlockedLevel = this.unlockedLevel(owned, subjectDefinitions);
      const tests = subjectDefinitions.map((d) => {
        const matches = owned.filter(
          (t) => t.assessmentTestId === String(d._id)
        );
        const attempt =
          matches.find((t) => !t.completed) ?? matches.find((t) => t.completed);
        const status = attempt
          ? attempt.completed
            ? 'completed'
            : 'in-progress'
          : !incomplete && this.selectable(d, owned, unlockedLevel)
            ? 'available'
            : 'locked';
        return {
          id: String(d._id),
          name: d.name,
          level: d.level,
          questionCount: d.testQuestions.length,
          status,
          attemptId: attempt ? String(attempt._id) : null,
        } as const;
      });
      const graded = completed.filter((t) =>
        tests.some((d) => d.id === t.assessmentTestId)
      );
      const total = graded.reduce(
        (sum, t) =>
          sum +
          (tests.find((d) => d.id === t.assessmentTestId)?.questionCount ?? 0),
        0
      );
      return {
        subject,
        sectionTitle:
          definitions.find((d) => d.subject === subject)?.sectionTitle ||
          owned.find((t) => t.sectionTitle)?.sectionTitle ||
          subject,
        tests,
        completedCount: completed.length,
        passedCount: passed.length,
        highestPassedLevel: Math.max(
          0,
          ...passed.map(
            (t) => tests.find((d) => d.id === t.assessmentTestId)?.level ?? 0
          )
        ),
        accuracy: total
          ? Math.round(
              (100 * graded.reduce((sum, t) => sum + t.score, 0)) / total
            )
          : null,
      };
    });
  }
  async saveAnswers(id: string, userId: string, answers: string[]) {
    return this.writes.run('save_answers', async () => {
      const attempt = await this.ownedAttempt(id, userId);
      if (attempt.completed)
        throw new ConflictException('Assessment attempt already completed');
      const definition = await this.fetchAssessmentTest(
        attempt.assessmentTestId
      );
      if (
        answers.length !== definition.testQuestions.length ||
        answers.some(
          (a, i) =>
            a !== '' &&
            !definition.testQuestions[i].choices.some((c) => c.value === a)
        )
      )
        throw new BadRequestException(
          'Provide a valid choice or an empty slot for every question'
        );
      const updated = await this.attempts
        .findOneAndUpdate(
          { _id: id, ...this.owner(userId), completed: false },
          { $set: { draftAnswers: answers, lastUpdated: new Date() } },
          { new: true, runValidators: true }
        )
        .maxTimeMS(5000)
        .exec();
      if (!updated)
        throw new ConflictException('Assessment attempt already completed');
      return this.enriched(updated, definition);
    });
  }
  async result(id: string, userId: string) {
    const attempt = await this.ownedAttempt(id, userId);
    if (!attempt.completed)
      throw new ConflictException(
        'Complete the assessment before viewing feedback'
      );
    const definition = await this.fetchAssessmentTest(attempt.assessmentTestId);
    return {
      attempt: this.enriched(attempt, definition),
      questions: definition.testQuestions.map((q, i) => {
        const correct = attempt.userAnswers[i] === q.answer;
        return {
          question: q.question,
          selectedAnswer: attempt.userAnswers[i] ?? '',
          correctAnswer: q.answer,
          correct,
          feedback: correct ? q.correctResponse : q.incorrectResponse,
        };
      }),
    };
  }
  async submitTest(id: string, answers: string[], userId: string) {
    return this.writes.run('submit', async () => {
      const attempt = await this.ownedAttempt(id, userId);
      if (attempt.completed)
        throw new ConflictException('Assessment attempt already completed');
      const definition = await this.fetchAssessmentTest(
        attempt.assessmentTestId
      );
      if (
        answers.length !== definition.testQuestions.length ||
        answers.some(
          (a, i) =>
            !definition.testQuestions[i].choices.some((c) => c.value === a)
        )
      )
        throw new BadRequestException(
          'Provide one valid choice for every question'
        );
      const score = answers.filter(
        (a, i) => a === definition.testQuestions[i].answer
      ).length;
      const updated = await this.attempts
        .findOneAndUpdate(
          { _id: id, ...this.owner(userId), completed: false },
          {
            $set: {
              completed: true,
              score,
              passed: score === answers.length,
              userAnswers: answers,
              draftAnswers: [],
              lastUpdated: new Date(),
            },
          },
          { new: true, runValidators: true }
        )
        .maxTimeMS(5000)
        .exec();
      if (!updated)
        throw new ConflictException('Assessment attempt already completed');
      return updated;
    });
  }
}
