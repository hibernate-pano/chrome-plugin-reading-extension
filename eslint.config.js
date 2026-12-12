import globals from "globals";
import pluginJs from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tseslintParser from "@typescript-eslint/parser";

/**
 * Import order used by every source file: external packages (React first),
 * type-only imports, relative values (components and utilities), then CSS.
 * Enforced here rather than by a plugin so the rule needs no new dependency.
 */
const importGroups = {
  meta: {
    type: "layout",
    docs: { description: "enforce React → types → components/utilities → CSS import order" },
    schema: [],
    messages: {
      order:
        "Imports must be ordered React/external → type → component/utility → CSS ({{actual}} after {{previous}}).",
    },
  },
  create(context) {
    const names = ["React/external", "type", "component/utility", "CSS"];
    let previous = -1;
    return {
      ImportDeclaration(node) {
        const source = String(node.source.value);
        let group = 2;
        if (/\.css(\?.*)?$/.test(source)) group = 3;
        else if (!source.startsWith(".")) group = 0;
        else if (node.importKind === "type") group = 1;

        if (group < previous) {
          context.report({
            node,
            messageId: "order",
            data: { actual: names[group], previous: names[previous] },
          });
        } else {
          previous = group;
        }
      },
    };
  },
};

/** @type {import('eslint').Linter.Config[]} */
export default [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      "build/**",
      "coverage/**",
      "*.config.js",
      "*.config.ts",
      "vite.*.config.ts"
    ]
  },
  {
    files: ["**/*.{js,mjs,cjs,ts,jsx,tsx}"],
    languageOptions: { 
      globals: {
        ...globals.browser,
        ...globals.node,
        chrome: "readonly",
        NodeJS: "readonly"
      },
      parser: tseslintParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: {
          jsx: true
        }
      }
    },
    plugins: {
      "@typescript-eslint": tseslint
    },
    rules: {
      ...pluginJs.configs.recommended.rules,
      ...tseslint.configs.recommended.rules,
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["error", {
        "argsIgnorePattern": "^_",
        "varsIgnorePattern": "^_"
      }],
      // no-undef is unreliable in TS projects: TypeScript already enforces
      // global type presence, and the rule produces false positives for
      // browser/RN globals (EventListener, React, etc.) when used as type
      // references. Disabled in favor of tsc + the rules above.
      "no-undef": "off"
    }
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { folio: { rules: { "import-groups": importGroups } } },
    rules: {
      "folio/import-groups": "error",
      // A nested <tr> is not a boundary of the outer table's cells; the row
      // list must come from HTMLTableElement.rows.
      "no-restricted-syntax": ["error", {
        selector:
          'CallExpression[callee.type="MemberExpression"][callee.property.name="querySelectorAll"][arguments.0.value="tr"]',
        message:
          "Use HTMLTableElement.rows: a nested <tr> is not a boundary of the outer table's cells.",
      }],
      "@typescript-eslint/naming-convention": [
        "error",
        { selector: "variable", format: ["camelCase", "UPPER_CASE"], leadingUnderscore: "allow" },
        { selector: "function", format: ["camelCase", "PascalCase"] },
        { selector: "parameter", format: ["camelCase"], leadingUnderscore: "allow" },
        { selector: "typeLike", format: ["PascalCase"] },
        { selector: "typeParameter", format: ["PascalCase"] },
        { selector: "default", format: ["camelCase"], leadingUnderscore: "allow" },
        // These names are dictated by DOM/chrome/React APIs, not by us.
        { selector: "property", format: null },
        { selector: "objectLiteralProperty", format: null },
        { selector: "typeProperty", format: null },
        { selector: "import", format: null }
      ]
    }
  }
];
