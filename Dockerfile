# ---- 构建阶段：安装依赖并构建静态资源 ----
FROM node:22-alpine AS build
WORKDIR /app

# 使用项目内配置的镜像源（.npmrc 指向 npmmirror）
COPY .npmrc package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY . .
RUN npm run build

# ---- 运行阶段：nginx 托管静态文件 ----
FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
