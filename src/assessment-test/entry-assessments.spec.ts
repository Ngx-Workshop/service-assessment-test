import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateAssessmentTestDto } from './dto/definition.dto';
import { assertUnlinked, learnerDefinitions } from './entry-assessments';
import { AssessmentTestService } from './assessment-test.service';
import { AssessmentWriteService } from './assessment-write.service';
import { model } from 'mongoose';
import { AssessmentTestSchema } from './schemas/assessment-test.schemas';

describe('Entry assessment authoring', () => {
  const input = {
    name: 'Basics',
    level: 1,
    isEntryAssessment: true,
    testQuestions: [
      {
        question: 'Select A',
        choices: [{ value: 'A' }, { value: 'B' }],
        answer: 'A',
        correctResponse: 'Yes',
        incorrectResponse: 'No',
      },
    ],
  };
  const Model = model('EntryTest', AssessmentTestSchema);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('allows a missing subject only for an explicit entry test', async () => {
    const errors = (value: unknown) =>
      validate(plainToInstance(CreateAssessmentTestDto, value));
    expect(await errors(input)).toHaveLength(0);
    for (const invalid of [
      { ...input, isEntryAssessment: false },
      { ...input, isEntryAssessment: 'true' },
      { ...input, subject: '' },
    ]) {
      expect((await errors(invalid)).length).toBeGreaterThan(0);
    }
  });
  it('reserves a subject identifier and prevents unreachable levels', async () => {
    const save = jest
      .spyOn(Model.prototype, 'save')
      .mockResolvedValue(undefined);
    const writes = {
      run: (_op: string, execute: () => unknown) => execute(),
    } as unknown as AssessmentWriteService;
    const service = new AssessmentTestService(
      {} as never,
      Model as never,
      writes
    );
    await expect(service.create({ ...input, level: 2 })).rejects.toThrow(
      'Level 1'
    );
    await service.create(input);
    expect(save.mock.instances[0]).toMatchObject({
      subject: expect.stringMatching(/^[a-f0-9]{24}$/) as string,
      isEntryAssessment: true,
    });
  });
  it('exposes only the linked entry and protects its reference from deletion or reassignment', async () => {
    const active = new Model({
      ...input,
      subject: 'angular',
    });
    const other = new Model({
      ...input,
      subject: 'angular',
    });
    const section = {
      _id: 'angular',
      sectionTitle: 'Angular',
      entryAssessmentId: String(active._id),
    };
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(Response.json({ sections: { angular: section } }))
      );
    const available = await learnerDefinitions([active, other], []);
    expect(available.map((t) => String(t._id))).toEqual([
      section.entryAssessmentId,
    ]);
    expect(active.sectionTitle).toBe('Angular');
    await expect(assertUnlinked(active)).rejects.toThrow('replacement');
    await expect(assertUnlinked(other)).resolves.toBeUndefined();
  });
});
