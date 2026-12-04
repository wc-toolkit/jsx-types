import fs from "fs";
import path from "path";
import { JsxFramework, JsxTypesOptions } from "./types";
import {
  Component,
  getAllComponents,
  getComponentDetailsTemplate,
  getComponentPublicProperties,
  getMemberDescription,
  toPascalCase,
} from "@wc-toolkit/cem-utilities";
import type * as cem from "custom-elements-manifest";
import { Logger } from "./logger";
import { GLOBAL_EVENTS, GLOBAL_PROPS } from "./global-types";
import prettier from "@prettier/sync";

const FILE_EXTENSIONS = [
  ".d.ts",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
];

const DEFAULT_OPTIONS: JsxTypesOptions = {
  fileName: "custom-element-jsx.d.ts",
  outdir: "./",
  exclude: [],
  prefix: "",
  suffix: "",
};

/**
 * Appends `| undefined` to a type expression so JSX optional props accept
 * explicit `undefined` values under TypeScript's `exactOptionalPropertyTypes`.
 *
 * Since `prop?: T | undefined` is behaviorally identical to `prop?: T` when
 * the flag is off and fixes TS2375 when it's on, we always emit `| undefined`
 * for maximum downstream compatibility.
 *
 * - Function/arrow types are wrapped in parentheses to avoid changing the
 *   precedence of `| undefined` (e.g. `((e: T) => void) | undefined`).
 * - Types that already terminate in `undefined` are left untouched to avoid
 *   producing `X | undefined | undefined`.
 */
function appendUndefined(type: string): string {
  const trimmed = type.trim();

  if (trimmed === "undefined" || /\|\s*undefined\s*\)*\s*$/.test(trimmed)) {
    return type;
  }

  if (trimmed.includes("=>")) {
    return `(${type}) | undefined`;
  }

  return `${type} | undefined`;
}

/**
 * Escapes `*\/` sequences so descriptions (e.g. globs like `src/**\/*.svg`)
 * cannot terminate the surrounding JSDoc block comment early.
 */
function escapeJsDoc(text: string): string {
  return text.replace(/\*\//g, "*\\/");
}

/**
 * Applies {@link appendUndefined} to every optional property declaration
 * (`name?: Type;`) in a static template string such as `GLOBAL_PROPS`.
 *
 * Uses a bracket-depth tracker to correctly handle multi-line type expressions
 * (e.g. user-supplied `globalEvents` with object literal, generic, or
 * parenthesized union types spanning multiple lines) rather than a
 * line-by-line regex.
 */
function appendUndefinedToTemplate(template: string): string {
  const lines = template.split("\n");
  const result: string[] = [];
  let accumulated: string[] = [];
  let depth = 0;

  const flush = () => {
    if (accumulated.length === 0) return;

    const block = accumulated.join("\n");
    accumulated = [];

    const match =
      /^(\s*(?:"[^"]+"|[a-zA-Z_$][\w$-]*)\?:\s*)([\s\S]+);\s*$/.exec(block);

    if (match) {
      result.push(`${match[1]}${appendUndefined(match[2])};`);
    } else {
      result.push(block);
    }
  };

  const processSingleLine = (line: string) => {
    const match = /^(\s*(?:"[^"]+"|[a-zA-Z_$][\w$-]*)\?:\s*)(.+);\s*$/.exec(
      line,
    );

    if (match) {
      result.push(`${match[1]}${appendUndefined(match[2])};`);
    } else {
      result.push(line);
    }
  };

  for (const line of lines) {
    const opens = (line.match(/[<{(]/g) || []).length;
    const closes = (line.match(/[>})]/g) || []).length;

    if (depth === 0 && opens === 0) {
      flush();
      processSingleLine(line);
    } else {
      accumulated.push(line);
      depth += opens - closes;
      if (depth <= 0) {
        depth = 0;
        flush();
      }
    }
  }

  flush();
  return result.join("\n");
}

/**
 * Generates TypeScript type definitions for custom elements to be used in JSX
 *
 * @param manifest - Custom Elements Manifest containing component definitions
 * @param options - Configuration options for type generation
 */
export function generateJsxTypes(
  manifest: cem.Package,
  options: JsxTypesOptions = {},
) {
  const mergedOptions = { ...DEFAULT_OPTIONS, ...options };
  const log = new Logger(mergedOptions.debug);

  if (mergedOptions.skip) {
    log.yellow("[jsx-types] - Skipped");
    return;
  }

  if (!manifest || !manifest.modules || manifest.modules.length === 0) {
    log.red("[jsx-types] - No modules found in the manifest.");
    return;
  }

  if (!mergedOptions.outdir) {
    log.red("[jsx-types] - No output directory specified.");
    return;
  }

  warnOfUnknownFrameworks(mergedOptions.frameworks);

  log.log("[jsx-types] - Generating types...");

  const template = getTypeTemplate(structuredClone(manifest), mergedOptions);

  // save file only if a filename is provided
  if (mergedOptions.fileName) {
    createOutDir(mergedOptions.outdir!);
    saveFile(mergedOptions.outdir!, mergedOptions.fileName!, template);
    log.green(
      `[jsx-types] - Generated "${path.join(mergedOptions.outdir!, mergedOptions.fileName)}".`,
    );
  } else {
    log.yellow(
      `[jsx-types] - File generation skipped because \`fileName\` was not defined.`,
    );
  }

  return template;
}

function getImports(manifest: cem.Package, options: JsxTypesOptions) {
  const imports = new Map<string, Set<string>>();
  const componentModules = new Map<
    string,
    { modulePath: string; tagName?: string }
  >();

  manifest.modules.forEach((module) => {
    if (
      !module.declarations ||
      !module.declarations.length ||
      !module.declarations.some((d) => (d as cem.CustomElement).customElement)
    ) {
      return;
    }

    module.declarations?.forEach((element) => {
      const component = element as cem.CustomElement;

      if (
        !component.customElement ||
        !component.name ||
        options.exclude?.includes(component.name)
      ) {
        return;
      }

      if (isCssOnlyComponent(component, module)) return;

      componentModules.set(component.name, {
        modulePath: module.path,
        tagName: component.tagName,
      });
    });

    if (options.globalTypePath) {
      module.exports?.forEach((exportDeclaration) => {
        const exportName = exportDeclaration.declaration.name;

        if (!exportName || exportName === "*") {
          return;
        }

        addImport(imports, options.globalTypePath!, exportName);
      });
    } else {
      module.declarations?.forEach((element) => {
        const component = element as cem.CustomElement;

        if (!component.customElement || !component.name) {
          return;
        }

        if (isCssOnlyComponent(component, module)) {
          return;
        }

        const importPath = getComponentImportPath(
          component.name,
          component.tagName,
          module.path,
          options,
        );

        module.exports?.forEach((exportDeclaration) => {
          const exportName = exportDeclaration.declaration.name;

          if (!exportName || exportName === "*") {
            return;
          }

          if (!(options.defaultExport && exportName === component.name)) {
            addImport(imports, importPath, exportName);
          }
        });

        if (options.defaultExport) {
          addImport(imports, importPath, `default as ${component.name}`);
        }
      });
    }
  });

  if (options.useCemTypes) {
    getAllComponents(manifest, options.exclude).forEach((component) => {
      if (!component.name || isCssOnlyComponent(component, manifest)) {
        return;
      }

      const componentModule = componentModules.get(component.name);

      if (!componentModule) {
        return;
      }

      getComponentProps(component).forEach((prop) => {
        const propType = getResolvedPropType(prop, options);

        propType?.references?.forEach((reference) => {
          if (!reference.name || reference.name === "default") {
            return;
          }

          const importPath = getTypeImportPath(
            reference,
            componentModule.modulePath,
            component,
            options,
          );

          if (!importPath) {
            return;
          }

          addImport(imports, importPath, reference.name);
        });
      });
    });
  }

  const importedEventDetails = new Set<string>();
  getAllComponents(manifest, options.exclude).forEach((component) => {
    if (
      !component.name ||
      !component.events?.length ||
      options.exclude?.includes(component.name)
    ) {
      return;
    }
    if (isCssOnlyComponent(component, manifest)) return;

    const componentModule = componentModules.get(component.name);
    if (!componentModule) {
      return;
    }

    const importPath = options.globalTypePath
      ? options.globalTypePath
      : getComponentImportPath(
          component.name,
          component.tagName,
          componentModule.modulePath,
          options,
        );

    component.events.forEach((event) => {
      if (!event.type?.text) {
        return;
      }

      const match = /^CustomEvent<(.+)>$/.exec(event.type.text);
      if (!match) {
        return;
      }

      const detail = match[1].trim();
      if (/^[A-Z][\w$]*$/.test(detail) && !importedEventDetails.has(detail)) {
        importedEventDetails.add(detail);
        addImport(imports, importPath, detail);
      }
    });
  });

  return Array.from(imports.entries())
    .map(
      ([importPath, exportNames]) =>
        `import type { ${Array.from(exportNames).join(", ")} } from "${importPath}";`,
    )
    .join("\n");
}

function getTypeTemplate(manifest: cem.Package, options: JsxTypesOptions) {
  const components = getAllComponents(manifest, options.exclude).filter(
    (component) => !options.exclude?.includes(component.name),
  );
  const imports = getImports(manifest, options);
  const cssPropertiesTemplate = options.excludeCssCustomProperties
    ? ""
    : "export interface CSSProperties extends CustomCssProperties {}";
  return `
${imports}

/**
 * This type can be used to create scoped tags for your components.
 *
 * Usage:
 *
 * \`\`\`ts
 * import type { ScopedElements } from "path/to/library/jsx-integration";
 *
 * declare module "my-library" {
 *   namespace JSX {
 *     interface IntrinsicElements
 *       extends ScopedElements<'test-', ''> {}
 *   }
 * }
 * \`\`\`
 *
 * @deprecated Runtime scoped elements result in duplicate types and can confusing for developers. It is recommended to use the \`prefix\` and \`suffix\` options to generate new types instead.
 */
export type ScopedElements<
  Prefix extends string = "",
  Suffix extends string = ""
> = {
  [Key in keyof CustomElements as \`\${Prefix}\${Key}\${Suffix}\`]: CustomElements[Key];
};

${
  options.stronglyTypedEvents
    ? `/**
  * A generic type for strongly typing custom events with their targets
  * @template T - The type of the event target (extends EventTarget)
  * @template D - The type of the detail payload for the custom event
  */
 type TypedEvent<
   T extends EventTarget,
   E = Event
 > = E & {
   target: T;
 };`
    : ""
}

type BaseProps<T extends HTMLElement> = {
${appendUndefinedToTemplate(GLOBAL_PROPS)}
} ${options.allowUnknownProps ? `& Record<string, any>` : ""};

type BaseEvents = {
${appendUndefinedToTemplate(options.includeDefaultDOMEvents ? GLOBAL_EVENTS : "")}
${appendUndefinedToTemplate(Object.hasOwn(options, "globalEvents") ? (options.globalEvents ?? "") : "")}
};

${components
  ?.map((component: Component) => {
    if (!component.name || !component.tagName) {
      return "";
    }

    const cssOnly = isCssOnlyComponent(component, manifest);
    const componentName = getGeneratedComponentName(component, manifest);
    const cachedProps =
      getComponentProps(component, cssOnly)?.filter(
        (prop) => !prop.readonly && !prop.static,
      ) || [];

    const strongEventTypes = getStrongEventTypes(component, manifest);

    let solidTypes = "";

    return `
${options.stronglyTypedEvents ? getStronglyTypedEvents(component, manifest) : ""}

export type ${componentName}Props = {
${(() => {
  if (!cachedProps?.length) {
    return "";
  }

  return cachedProps.reduce((acc, prop) => {
    const description = escapeJsDoc(
      getMemberDescription(prop.description, prop.deprecated),
    );
    const typeInfo = getResolvedPropType(prop, options);
    const type = getPropType(componentName, prop, typeInfo, options, cssOnly);
    const undefinedType = appendUndefined(type);

    // Check if we already have this property in the accumulator
    const propExists = prop.propName
      ? acc.includes(`  "${prop.propName}"?:`)
      : false;
    const attrExists = prop.attrName && acc.includes(`  "${prop.attrName}"?:`);

    let result = acc;

    // Add attribute declaration if it exists and doesn't match property name
    if (prop.attrName && prop.propName !== prop.attrName && !attrExists) {
      if (prop.propName !== prop.attrName) {
        result += `  /** ${description} */
          "${prop.attrName}"?: ${undefinedType};\n`;
      }
      solidTypes += `  /** ${description} */
        "${(typeInfo?.text || prop.type?.text || "").includes("boolean") ? "bool" : "attr"}:${prop.attrName}"?: ${undefinedType};\n`;
    }

    // Add property declaration if it doesn't exist yet
    if (prop.propName && !propExists) {
      result += `  /** ${description} */
        "${prop.propName}"?: ${undefinedType};\n`;
      solidTypes += `  /** ${description} */
        "prop:${prop.propName}"?: ${undefinedType};\n`;
    }

    return result;
  }, "");
})()}
${
  component.events
    ?.filter((e) => e.name)
    ?.map((event) => {
      const eventType = event.type?.text?.startsWith("{")
        ? `CustomEvent<${event.type.text}>`
        : event.type?.text || "Event";
      const eventHandlerType = `(e: ${getEventTypeName(
        eventType,
        strongEventTypes?.find((x) => x.name === event.name)?.newType || null,
        componentName,
        options.stronglyTypedEvents,
      )}) => void`;
      const undefinedHandlerType = appendUndefined(eventHandlerType);
      solidTypes += `  /** ${escapeJsDoc(
        getMemberDescription(event.description, event.deprecated),
      )} */
  "on:${event.name}"?: ${undefinedHandlerType};\n`;
      return `  /** ${escapeJsDoc(
        getMemberDescription(event.description, event.deprecated),
      )} */
  "on${event.name}"?: ${undefinedHandlerType};\n`;
    })
    .join("") || ""
}
}

export type ${componentName}SolidJsProps = {
${solidTypes}
  /** Set the innerHTML of the element */
  innerHTML?: ${appendUndefined("string")};
  /** Set the textContent of the element */
  textContent?: ${appendUndefined("string | number")};
}`;
  })
  .join("\n")}

  export type CustomElements = {
${components
  .map((component) => {
    if (!component.name || !component.tagName) {
      return "";
    }

    const cssOnly = isCssOnlyComponent(component, manifest);
    const componentName = getGeneratedComponentName(component, manifest);
    let tagName = component.tagName;
    if (options.tagFormatter) {
      tagName = options.tagFormatter(component.tagName);
    } else if (options.prefix || options.suffix) {
      tagName = `${options.prefix}${component.tagName}${options.suffix}`;
    }

    return `

  /**
    ${escapeJsDoc(getComponentDetailsTemplate(component, options.componentDescriptionOptions, true))}
  */
    "${tagName}": Partial<${
      componentName
    }Props & BaseProps<${cssOnly ? "HTMLElement" : componentName}> & BaseEvents>;`;
  })
  .join("\n")}
  }

  export type CustomElementsSolidJs = {
${components
  .map((component) => {
    if (!component.name || !component.tagName) {
      return "";
    }

    const cssOnly = isCssOnlyComponent(component, manifest);
    const componentName = getGeneratedComponentName(component, manifest);
    let tagName = component.tagName;
    if (options.tagFormatter) {
      tagName = options.tagFormatter(component.tagName);
    } else if (options.prefix || options.suffix) {
      tagName = `${options.prefix}${component.tagName}${options.suffix}`;
    }

    return `

  /**
    ${escapeJsDoc(getComponentDetailsTemplate(component, options.componentDescriptionOptions, true))}
  */
    "${tagName}": Partial<${componentName}Props & ${
      componentName
    }SolidJsProps & BaseProps<${cssOnly ? "HTMLElement" : componentName}> & BaseEvents>;`;
  })
  .join("\n")}
  }

export type CustomCssProperties = {
${(() => {
  const uniqueCssProperties = new Set<string>();
  const cssPropertiesArray: string[] = [];

  components.forEach((component) => {
    component.cssProperties?.forEach((property) => {
      if (!uniqueCssProperties.has(property.name)) {
        uniqueCssProperties.add(property.name);
        cssPropertiesArray.push(
          `  /** ${escapeJsDoc(getMemberDescription(property.description, property.deprecated))} */
  "${property.name}"?: ${appendUndefined("string")};`,
        );
      }
    });
  });

  return cssPropertiesArray.join("\n");
})()}
}


${frameworkAugmentations(options.frameworks, cssPropertiesTemplate)}declare global {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}
`;
}

/** The augmentation of each framework's JSX, of {@link JsxTypesOptions.frameworks}: every one by default. */
const FRAMEWORK_AUGMENTATIONS: [
  JsxFramework,
  (cssPropertiesTemplate: string) => string,
][] = [
  [
    "react",
    (cssPropertiesTemplate) => `declare module 'react' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "react",
    (cssPropertiesTemplate) => `declare module 'react/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "react",
    (cssPropertiesTemplate) => `declare module 'react/jsx-dev-runtime' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "preact",
    (cssPropertiesTemplate) => `declare module 'preact' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "qwik",
    (cssPropertiesTemplate) => `declare module '@builder.io/qwik' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "stencil",
    (cssPropertiesTemplate) => `declare module '@stencil/core' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "hono",
    (cssPropertiesTemplate) => `declare module 'hono/jsx' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "react-native",
    (cssPropertiesTemplate) => `declare module 'react-native' {
  namespace JSX {
    interface IntrinsicElements extends CustomElements {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
  [
    "solid",
    (cssPropertiesTemplate) => `declare module "solid-js" {
  namespace JSX {
    interface IntrinsicElements extends CustomElementsSolidJs {}
  }
  ${cssPropertiesTemplate}
}

`,
  ],
];

/** The names of the frameworks of {@link FRAMEWORK_AUGMENTATIONS}, each once. */
const KNOWN_FRAMEWORKS = [
  ...new Set(FRAMEWORK_AUGMENTATIONS.map(([framework]) => framework)),
];

/**
 * Warns of each name of `frameworks` that is not a known framework, naming it and listing the
 * known ones. It warns whether `debug` is set or not, since a typo of a name, of a JSON config or a
 * JavaScript caller that no type checks, leaves that framework out without a trace otherwise.
 */
function warnOfUnknownFrameworks(frameworks: JsxFramework[] | undefined) {
  for (const framework of frameworks ?? []) {
    if (!KNOWN_FRAMEWORKS.includes(framework)) {
      console.warn(
        `[jsx-types] - Unknown framework "${framework}" in "frameworks", ignored. Known frameworks: ${KNOWN_FRAMEWORKS.join(", ")}.`,
      );
    }
  }
}

function frameworkAugmentations(
  frameworks: JsxFramework[] | undefined,
  cssPropertiesTemplate: string,
): string {
  return FRAMEWORK_AUGMENTATIONS.filter(
    ([framework]) => !frameworks || frameworks.includes(framework),
  )
    .map(([, augmentation]) => augmentation(cssPropertiesTemplate))
    .join("");
}

type ComponentProp = {
  attrName?: string;
  propName?: string;
  description?: string;
  deprecated?: boolean | string;
  readonly?: boolean;
  static?: boolean;
  type?: cem.Type;
  attribute?: cem.Attribute;
  property?: cem.ClassField;
};

function addImport(
  imports: Map<string, Set<string>>,
  importPath: string,
  exportName: string,
) {
  if (
    Array.from(imports.entries()).some(
      ([existingPath, exportNames]) =>
        existingPath !== importPath && exportNames.has(exportName),
    )
  ) {
    return;
  }

  const existing = imports.get(importPath);

  if (existing) {
    existing.add(exportName);
    return;
  }

  imports.set(importPath, new Set([exportName]));
}

function getComponentImportPath(
  componentName: string,
  tagName: string | undefined,
  modulePath: string,
  options: JsxTypesOptions,
) {
  return typeof options.componentTypePath === "function"
    ? options.componentTypePath(componentName, tagName, modulePath)
    : normalizeImportPath(modulePath, options.outdir);
}

function normalizeImportPath(importPath: string, outdir?: string) {
  if (
    importPath.startsWith("@") &&
    !FILE_EXTENSIONS.some((extension) => importPath.endsWith(extension))
  ) {
    return importPath;
  }
  const looksLikeFilePath =
    path.isAbsolute(importPath) ||
    importPath.startsWith(".") ||
    importPath.includes("/") ||
    FILE_EXTENSIONS.some((extension) => importPath.endsWith(extension));
  if (!looksLikeFilePath) return importPath;

  const relativePath = path
    .relative(path.resolve(outdir || "./"), path.resolve(importPath))
    .split(path.sep)
    .join("/");
  return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
}

function getTypeImportPath(
  reference: cem.TypeReference,
  componentModulePath: string,
  component: Component,
  options: JsxTypesOptions,
) {
  if (reference.package) {
    return reference.package;
  }

  if (!reference.module) {
    return null;
  }

  if (reference.module === componentModulePath) {
    if (options.globalTypePath) {
      return options.globalTypePath;
    }

    if (component.name) {
      return getComponentImportPath(
        component.name,
        component.tagName,
        componentModulePath,
        options,
      );
    }
  }

  return normalizeImportPath(reference.module, options.outdir);
}

function isCssOnlyComponent(
  component: { superclass?: cem.Reference; name?: string; tagName?: string },
  source?: cem.Package | cem.JavaScriptModule,
) {
  if (component.superclass?.name === "HTMLUnknownElement") return true;
  if (!component.name || !component.tagName) return false;
  if (
    component.name === component.tagName ||
    !/^[A-Za-z_$][\w$]*$/.test(component.name)
  ) {
    return true;
  }
  if (!source) return false;

  const module =
    "modules" in source
      ? source.modules.find((candidate) =>
          candidate.declarations?.some(
            (declaration) => declaration.name === component.name,
          ),
        )
      : source;
  if (!module) return false;
  return !module.exports?.some(
    (declaration) =>
      declaration.kind === "js" &&
      (declaration.name === component.name ||
        declaration.declaration.name === component.name),
  );
}

function getGeneratedComponentName(component: Component, source?: cem.Package) {
  return isCssOnlyComponent(component, source)
    ? toPascalCase(component.tagName || component.name)
    : component.name;
}

function getComponentProps(
  component: Component,
  cssOnly = isCssOnlyComponent(component),
): ComponentProp[] {
  const properties = getComponentPublicProperties(
    component,
  ) as cem.ClassField[];
  const propertyMap = new Map(
    properties.map((property) => [property.name, property]),
  );
  const attributeProps =
    component.attributes?.map((attribute) => ({
      attrName: attribute.name,
      propName: cssOnly
        ? attribute.fieldName || attribute.name
        : attribute.fieldName,
      description: attribute.description,
      deprecated: attribute.deprecated,
      readonly: false,
      static: false,
      type: attribute.type,
      attribute,
      property: attribute.fieldName
        ? propertyMap.get(attribute.fieldName)
        : undefined,
    })) || [];
  const attributePropNames = new Set(
    attributeProps
      .map((attribute) => attribute.propName)
      .filter((propName): propName is string => Boolean(propName)),
  );
  const propertyOnlyProps = properties
    .filter((property) => !attributePropNames.has(property.name))
    .map((property) => ({
      attrName: undefined,
      propName: property.name,
      description: property.description,
      deprecated: property.deprecated,
      readonly: property.readonly,
      static: property.static,
      type: property.type,
      attribute: undefined,
      property,
    }));

  return [...attributeProps, ...propertyOnlyProps];
}

function getTypeFromSource(
  source: cem.Attribute | cem.ClassField | undefined,
  sourceKey: string,
) {
  const candidate = source
    ? (source as unknown as Record<string, unknown>)[sourceKey]
    : undefined;

  if (
    candidate &&
    typeof candidate === "object" &&
    "text" in candidate &&
    typeof candidate.text === "string"
  ) {
    return candidate as cem.Type;
  }

  return undefined;
}

function getResolvedPropType(prop: ComponentProp, options: JsxTypesOptions) {
  const sourceKey = options.typesSrc || "type";

  return (
    getTypeFromSource(prop.property, sourceKey) ??
    getTypeFromSource(prop.attribute, sourceKey) ??
    (sourceKey === "type"
      ? undefined
      : getTypeFromSource(prop.property, "type")) ??
    (sourceKey === "type"
      ? undefined
      : getTypeFromSource(prop.attribute, "type")) ??
    prop.type
  );
}

function getPropType(
  componentName: string,
  prop: ComponentProp,
  propType: cem.Type | undefined,
  options: JsxTypesOptions,
  cssOnly = false,
) {
  if (options.useCemTypes || cssOnly) {
    return cssOnly
      ? normalizeCssUnion(propType?.text || "unknown")
      : propType?.text || "unknown";
  }

  return prop.propName ? `${componentName}['${prop.propName}']` : "unknown";
}

function normalizeCssUnion(type: string) {
  const tsTypes = new Set([
    "any",
    "bigint",
    "boolean",
    "false",
    "never",
    "null",
    "number",
    "object",
    "string",
    "symbol",
    "this",
    "true",
    "undefined",
    "unknown",
    "void",
  ]);
  return type
    .split("|")
    .map((member) => {
      const value = member.trim();
      return /^[a-z][\w-]*$/.test(value) && !tsTypes.has(value)
        ? JSON.stringify(value)
        : value;
    })
    .join(" | ");
}

function getEventTypeName(
  eventType: string,
  strongEventType: string | null,
  componentName: string = "",
  stronglyTyped?: boolean,
) {
  return stronglyTyped
    ? (strongEventType ?? `${componentName}ElementEvent`)
    : eventType;
}

function getStrongEventTypes(component: Component, manifest?: cem.Package) {
  const eventTypes = component?.events
    ?.filter((e) => e.name)
    ?.map((event) => ({
      name: event.name,
      type: event?.type?.text,
    }));

  if (!eventTypes) {
    return [];
  }

  return eventTypes
    .filter(
      (eventType) =>
        eventType.type &&
        eventType.type !== "Event" &&
        eventType.type !== "CustomEvent",
    )
    .map((eventType) => {
      return {
        name: eventType.name,
        type: eventType.type.startsWith("{")
          ? `CustomEvent<${eventType.type}>`
          : eventType.type,
        newType: `${getGeneratedComponentName(component, manifest)}${toPascalCase(eventType.name)}ElementEvent`,
      };
    });
}

function getStronglyTypedEvents(
  component: Component,
  manifest?: cem.Package,
): string {
  if (!component.events?.length) {
    return "";
  }

  const eventTypes = getStrongEventTypes(component, manifest);
  const componentName = getGeneratedComponentName(component, manifest);
  const eventTarget = isCssOnlyComponent(component, manifest)
    ? "HTMLElement"
    : componentName;
  const types: string[] = [
    `/** \`${componentName}\` component event */
     export type ${componentName}ElementEvent<E = Event> = TypedEvent<${eventTarget}, E>;`,
  ];

  eventTypes.forEach((eventType) => {
    types.push(
      `/** \`${eventType.name}\` event type */
       export type ${eventType.newType} = ${componentName}ElementEvent<${eventType.type}>;`,
    );
  });

  return types.join("\n");
}

function createOutDir(outDir: string) {
  if (outDir !== "./" && !fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }
}

function saveFile(outDir: string, fileName: string, contents: string) {
  const outputPath = path.join(outDir, fileName);

  fs.writeFileSync(
    outputPath,
    prettier.format(contents, { parser: "typescript", printWidth: 80 }),
  );

  return outputPath;
}
