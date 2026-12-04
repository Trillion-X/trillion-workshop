// tools/lessons-and-learning-paths/show/CourseLinks.tsx
//
// PURPOSE
//   The other courses under a course page: a heading over the same picture cards the catalogue draws (CourseList.tsx
//   CourseCards: picture, category and lesson count, title, short description), every course but the one the page is about.
//   `current` leaves that course out. It reads the answer of tool:read-the-courses (do-work/courses.ts readCourses), the same
//   props as CourseList.tsx. Until Dec 3 2026 it drew a plain list of titles and lesson counts; the owner found it ugly beside
//   the catalogue's cards, so a course now looks one way wherever it is listed.
//
// NON-NEGOTIABLE INVARIANTS
//   1. View is pure: no fetch and no window while it renders. Every word is a prop or the answer's own.
//   2. A course's address is base_path and its slug; the count is the answer's own lesson_count, left out when the answer has none.
//   3. Nothing is drawn when no course is left after leaving out `current`.
//   4. Everything drawn is a shared part (Text and the catalogue's CourseCards); no raw HTML and no inline styling.
//   5. A card stays inside its column at every width: CourseCards gives each link `wrap` and one column of `grid-cols-1`.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Text } from '../../ui/show/text/Text.tsx';
import { CourseCards, type LessonWords } from './CourseList.tsx';
import type { CatalogueAnswer } from '../do-work/courses.ts';

export type CourseLinksProps = CatalogueAnswer & {
  heading?: string;
  base_path?: string;
  /** The slug of the course the page is about; it is left out. */
  current?: string;
  /** Where a course's picture is, with {image} standing for its picture id. */
  image_template?: string;
  /** The word after the count of lessons, singular and plural. */
  lessonWords?: LessonWords;
};

export function View({ courses, heading, current, ...cards }: CourseLinksProps) {
  const others = courses.filter(course => course.slug !== current);
  if (others.length === 0) return null;
  return (
    <Text as="section" className="grid gap-4" data-course-links>
      {heading ? <Text as="h2" variant="heading-lg">{heading}</Text> : null}
      <CourseCards courses={others} {...cards} />
    </Text>
  );
}
