# DataBinding Analyzer 设计文档

## 功能

扫描Android项目中的`@BindingAdapter`定义，提取图片加载相关的配置。

## 使用方式

```bash
node databinding_analyzer.ts \
  --android-project <android_project_dir> \
  --output <output.json>
```

## 输出格式

```json
{
  "bindingAdapters": [
    {
      "attribute": "url",
      "location": "app/src/main/java/com/example/CustomDataBindAdapter.java:31",
      "imageLoader": "Glide",
      "placeholder": "R.mipmap.ic_placeholder_default",
      "error": "R.mipmap.ic_placeholder_default",
      "transform": null
    }
  ]
}
```

## 识别规则

### 1. 定位BindingAdapter

```bash
grep -r "@BindingAdapter" --include="*.java" --include="*.kt"
```

### 2. 过滤图片相关

**条件**（满足任一）：
- 属性名包含：url, image, icon, avatar, photo, picture
- 方法参数包含：ImageView

### 3. 解析方法体

**正则模式**：

```typescript
// Glide
/Glide\.with\(.*?\)\.load\(/
/\.placeholder\((R\.\w+\.\w+)\)/
/\.error\((R\.\w+\.\w+)\)/
/\.transform\(new\s+(\w+)\(/
/\.apply\(.*?CircleCrop.*?\)/

// Coil
/imageView\.load\(/
/\.placeholder\(/

// Picasso
/Picasso\.get\(\)\.load\(/
```

### 4. Transform识别

| Java代码 | 识别为 |
|----------|--------|
| `new CircleCrop()` | "CircleCrop" |
| `CircleCrop.class` | "CircleCrop" |
| `new RoundedCorners(r)` | "RoundedCorners" |
| `new GlideRoundTransform(ctx, r)` | "RoundedCorners" |

## 错误处理

- 如果没有找到任何BindingAdapter，输出空数组
- 如果解析失败，记录在stderr，继续处理其他的
- 复杂的Glide配置无法完全解析时，只提取能识别的部分
